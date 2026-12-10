import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const Model = require("../Model.js")
const Logic = require("../ServiceModel.js")

// The service's decisions live in ServiceModel.js and are tested here
// directly; Service.qml only holds the state and wires them to timers and
// processes (its wiring is checked in panel.test.js).

const NOW = 1_800_000_000
const SCRIPT = "/plugins/liambeck99.update-center/bin/update-center-status"

describe("checks", () => {
  test("a request while a check runs joins it instead of starting another", () => {
    // Every monitor's panel, the timers and IPC call check(); one run serves all.
    expect(Logic.checkCommand(true, SCRIPT, "")).toBeNull()
    expect(Logic.checkCommand(false, SCRIPT, "")).toEqual([SCRIPT])
  })
  test("switched-off sources are passed on to the status script", () => {
    expect(Logic.checkCommand(false, SCRIPT, "aur,plugins")).toEqual([SCRIPT, "--skip", "aur,plugins"])
  })
  test("opening the panel checks again only once the last check is a couple of minutes old", () => {
    expect(Logic.isStale(NOW, NOW - 60)).toBe(false)
    expect(Logic.isStale(NOW, NOW - 120)).toBe(false)
    expect(Logic.isStale(NOW, NOW - 121)).toBe(true)
    // Never checked yet.
    expect(Logic.isStale(NOW, 0)).toBe(true)
  })
  test("the background check runs every checkIntervalHours, never more often than hourly", () => {
    expect(Logic.checkInterval(6)).toBe(6 * 3600 * 1000)
    expect(Logic.checkInterval(0)).toBe(3600 * 1000)
  })
})

describe("busy probe", () => {
  const idle = { busy: false, awaitingUpdate: false, awaitingSince: 0 }

  test("reads the probe's answer, treating junk as not busy", () => {
    expect(Logic.parseBusy('{"busy":true}')).toBe(true)
    expect(Logic.parseBusy('{"busy":false}')).toBe(false)
    expect(Logic.parseBusy("")).toBe(false)
    expect(Logic.parseBusy("not json")).toBe(false)
    expect(Logic.parseBusy("null")).toBe(false)
  })
  test("polls fast while an update is expected or running, else once a minute", () => {
    expect(Logic.busyPollInterval(false, false)).toBe(Logic.BUSY_POLL_SLOW)
    expect(Logic.busyPollInterval(true, false)).toBe(Logic.BUSY_POLL_FAST)
    expect(Logic.busyPollInterval(false, true)).toBe(Logic.BUSY_POLL_FAST)
  })
  test("an update that finishes, started anywhere, triggers a check and stops the fast poll", () => {
    const running = { busy: true, awaitingUpdate: true, awaitingSince: NOW - 30 }
    expect(Logic.afterBusy(running, false, NOW)).toEqual({ busy: false, awaitingUpdate: false, check: true })
    // From a terminal, with no panel button pressed.
    expect(Logic.afterBusy({ ...running, awaitingUpdate: false }, false, NOW).check).toBe(true)
  })
  test("an update starting shows as busy without a check", () => {
    const awaiting = { busy: false, awaitingUpdate: true, awaitingSince: NOW - 5 }
    expect(Logic.afterBusy(awaiting, true, NOW)).toEqual({ busy: true, awaitingUpdate: true, check: false })
    expect(Logic.afterBusy(idle, true, NOW)).toEqual({ busy: true, awaitingUpdate: false, check: false })
  })
  test("keeps waiting for a pressed update to start, but gives up after two minutes", () => {
    const pressed = at => ({ busy: false, awaitingUpdate: true, awaitingSince: at })
    expect(Logic.afterBusy(pressed(NOW - 60), false, NOW).awaitingUpdate).toBe(true)
    expect(Logic.afterBusy(pressed(NOW - 121), false, NOW)).toEqual({ busy: false, awaitingUpdate: false, check: false })
  })
  test("nothing happening changes nothing", () => {
    expect(Logic.afterBusy(idle, false, NOW)).toEqual({ busy: false, awaitingUpdate: false, check: false })
  })
})

describe("reminder", () => {
  const status = {
    checkedAt: NOW,
    lastUpdate: NOW - 10 * 86400,
    busy: false,
    sources: { system: { enabled: true, available: true, ok: true, error: "", packages: [{ name: "linux", from: "1-1", to: "2-1" }] } },
  }
  const plan = lastReminderAt => Model.reminderPlan(NOW, status.lastUpdate, lastReminderAt, Model.reminderCount(status), 7, 24)

  test("reads the last reminder from the state file, treating anything else as none", () => {
    expect(Logic.parseReminderState('{"lastReminderAt":1700000000}')).toBe(1700000000)
    expect(Logic.parseReminderState("")).toBeNull()
    expect(Logic.parseReminderState("{}")).toBeNull()
    expect(Logic.parseReminderState('{"lastReminderAt":"yesterday"}')).toBeNull()
    expect(Logic.parseReminderState("not json")).toBeNull()
    expect(Logic.parseReminderState("null")).toBeNull()
  })
  test("waits for a result and the state file, and stays quiet during an update", () => {
    expect(Logic.canRemind(status, true, false)).toBe(true)
    expect(Logic.canRemind(null, true, false)).toBe(false)
    // Until the state file is read, a restart could repeat the last reminder.
    expect(Logic.canRemind(status, false, false)).toBe(false)
    expect(Logic.canRemind(status, true, true)).toBe(false)
  })
  test("sends once: after it's remembered, the next look holds off", () => {
    expect(Model.shouldNotify(plan(null), status)).toBe(true)
    expect(Model.shouldNotify(plan(NOW), status)).toBe(false)
  })
  test("the notification runs the full update when clicked", () => {
    const body = Model.notificationBody(NOW, status.lastUpdate, 1)
    const argv = Logic.reminderCommand(body, "/p/bin/update-all", ["--system", "--plugins"])
    expect(argv.slice(0, 7)).toEqual(["omarchy-notification-send", "-g", "", "-u", "normal", "Time to update", body])
    expect(argv.slice(7)).toEqual(["--exec", "omarchy-launch-floating-terminal-with-presentation", "'/p/bin/update-all'", "--system", "--plugins"])
  })
  test("remembers when it was sent in the state dir, read back the same way", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "update-center-")), "state's dir")
    const argv = Logic.saveReminderCommand(dir, 1700000000)
    const p = Bun.spawnSync(argv)
    expect(p.exitCode).toBe(0)
    expect(Logic.parseReminderState(readFileSync(join(dir, "state.json"), "utf8"))).toBe(1700000000)
  })
})

describe("update command", () => {
  test("opens the floating terminal on update-all with the given flags", () => {
    expect(Logic.updateCommand("/p/bin/update-all", ["--flatpak"]))
      .toBe("omarchy-launch-floating-terminal-with-presentation ''\\''/p/bin/update-all'\\''' --flatpak")
  })
  test("shellQuote survives one shell per quoting, spaces and quotes included", () => {
    const path = "/home/o'brien/my plugins/bin/update-all"
    const once = Bun.spawnSync(["bash", "-c", "printf %s " + Logic.shellQuote(path)]).stdout.toString()
    expect(once).toBe(path)
    const twice = Logic.shellQuote(Logic.shellQuote(path))
    const unwrapped = Bun.spawnSync(["bash", "-c", "printf %s " + twice]).stdout.toString()
    const final = Bun.spawnSync(["bash", "-c", "printf %s " + unwrapped]).stdout.toString()
    expect(final).toBe(path)
  })
})

// ServiceLink.js is a .pragma library: one copy per QML engine, shared by the
// service and every monitor's widget. Each test loads a fresh copy.
function link() {
  const code = readFileSync(join(import.meta.dir, "../ServiceLink.js"), "utf8").replace(/^\.pragma library$/m, "")
  return new Function(`${code}\nreturn { current, register, unregister, subscribe, unsubscribe }`)()
}

describe("ServiceLink", () => {
  test("a widget that subscribes follows a service that loads later and goes away", () => {
    const l = link()
    const seen = []
    l.subscribe(s => seen.push(s))
    expect(l.current()).toBeNull()
    const service = { id: 1 }
    l.register(service)
    expect(l.current()).toBe(service)
    l.unregister(service)
    expect(l.current()).toBeNull()
    expect(seen).toEqual([service, null])
  })
  test("on a reload the new service may load first; the old one going away doesn't clear it", () => {
    const l = link()
    const first = { id: 1 }, second = { id: 2 }
    l.register(first)
    l.register(second)
    l.unregister(first)
    expect(l.current()).toBe(second)
  })
  test("an unsubscribed widget hears nothing more", () => {
    const l = link()
    const seen = []
    const listener = s => seen.push(s)
    l.subscribe(listener)
    l.unsubscribe(listener)
    l.register({ id: 1 })
    expect(seen).toEqual([])
  })
})
