import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// Panel.qml and Service.qml need the shell to run, so these only read their wiring.
const qml = readFileSync(join(import.meta.dir, "../Panel.qml"), "utf8")
const service = readFileSync(join(import.meta.dir, "../Service.qml"), "utf8")

describe("Panel wiring", () => {
  test("the busy poll runs as soon as the service loads", () => {
    // Updating plugins (Update Center included) reloads the plugin mid-update;
    // a fresh one must not wait a minute to show "Updating…".
    const timer = service.match(/Timer \{[^}]*busyProc\.running = true[^}]*\}/)
    expect(timer).not.toBeNull()
    expect(timer[0]).toMatch(/triggeredOnStart:\s*true/)
  })

  test("the service's checks wait for the panel's settings", () => {
    // No check runs a switched-off source: both check timers wait for configure().
    const timers = service.match(/Timer \{[^{}]*root\.check\(\)[^{}]*\}/g)
    expect(timers).toHaveLength(2)
    for (const t of timers) expect(t).toMatch(/running:\s*root\.configured/)
    expect(service).toMatch(/function configure\(settings\)[\s\S]*?root\.configured = true/)
  })

  test("the service makes its decisions in ServiceModel.js", () => {
    expect(service).toMatch(/import "ServiceModel\.js" as Logic/)
    expect(service).toMatch(/Logic\.checkCommand\(statusProc\.running, root\.statusScript, root\.skip\)\s*if \(!command\) return/)
    expect(service).toMatch(/if \(Logic\.isStale\(/)
    expect(service).toMatch(/Logic\.afterBusy\(root, Logic\.parseBusy\(text\)/)
    expect(service).toMatch(/if \(!Logic\.canRemind\(root\.status, root\.reminderStateLoaded, root\.busy\)\) return/)
    expect(service).toMatch(/root\.lastReminderAt = Logic\.parseReminderState\(text\)/)
    expect(service).toMatch(/interval: Logic\.busyPollInterval\(root\.awaitingUpdate, root\.busy\)/)
    expect(service).toMatch(/Component\.onCompleted: ServiceLink\.register\(root\)/)
    expect(service).toMatch(/Component\.onDestruction: ServiceLink\.unregister\(root\)/)
  })

  test("a widget uses the shell's service, else the one in ServiceLink.js, and configures it", () => {
    expect(qml).toMatch(/readonly property var service: shellService \|\| linkedService/)
    expect(qml).toMatch(/ServiceLink\.subscribe\(root\.serviceListener\)/)
    expect(qml).toMatch(/Component\.onDestruction: ServiceLink\.unsubscribe\(root\.serviceListener\)/)
    expect(qml).toMatch(/onServiceChanged: configureService\(\)/)
    expect(qml).toMatch(/onServiceSettingsChanged: configureService\(\)/)
  })

  test("the reminder plan counts without plugins", () => {
    for (const file of [qml, service]) {
      expect(file).toMatch(/Model\.reminderPlan\(now, lastUpdate, lastReminderAt, remindable,/)
      expect(file).toMatch(/property int remindable: Model\.reminderCount\(status\)/)
    }
  })

  test("a package name with a url opens it and closes the panel; without one it is plain text", () => {
    const name = qml.match(/id: pkgName[\s\S]*?\n {18}\}\n/)
    expect(name).not.toBeNull()
    expect(name[0]).toMatch(/link: typeof modelData\.url === "string" \? modelData\.url : ""/)
    expect(name[0]).toMatch(/cursorShape: pkgName\.link !== "" \? Qt\.PointingHandCursor/)
    expect(name[0]).toMatch(/font\.underline: pkgLink\.containsMouse && link !== ""/)
    expect(name[0]).toMatch(/if \(pkgName\.link === ""\) return\s*Quickshell\.execDetached\(\["xdg-open", pkgName\.link\]\)\s*root\.close\(\)/)
  })

  test("a package row shows the plugin's manifest name, with its folder id on hover", () => {
    const name = qml.match(/id: pkgName[\s\S]*?\n {18}\}\n/)
    expect(name).not.toBeNull()
    expect(name[0]).toMatch(/text: Model\.displayName\(modelData\)\n/)
    expect(name[0]).toMatch(/hasTitle: text !== modelData\.name/)
    // Hover works for a renamed row even when it has no link.
    expect(name[0]).toMatch(/enabled: pkgName\.link !== "" \|\| pkgName\.hasTitle/)
    expect(name[0]).toMatch(/PanelToolTip \{\s*visible: pkgLink\.containsMouse && pkgName\.hasTitle\s*text: String\(modelData\.name\)/)
  })

  test("the reminder decision is the model's, not a check of every source's errors", () => {
    const fn = service.match(/function evaluateReminder\(\)[\s\S]*?\n  \}\n/)
    expect(fn).not.toBeNull()
    expect(fn[0]).toMatch(/if \(!Model\.shouldNotify\(root\.plan, root\.status\)\) return/)
    expect(fn[0]).not.toMatch(/hasErrors/)
  })

  test("the panel lists, counts and updates the selected tab only", () => {
    expect(qml).toMatch(/model: root\.tabGroups\n/)
    expect(qml).toMatch(/var command = root\.service\.updateCommandFor\(root\.tab\.key\)/)
    expect(qml).toMatch(/text: root\.busy \? "Updating…" : root\.tab\.button/)
    expect(qml).toMatch(/active: root\.tabPending > 0 && !root\.busy/)
    expect(service).toMatch(/function updateCommandFor\(tabKey\)[\s\S]*?Model\.tabUpdateArgs\(root\.status, tabKey\)/)
  })

  test("a single-source tab drops the group row and lists its packages open", () => {
    expect(qml).toMatch(/readonly property bool single: Model\.singleSource\(root\.tab\)/)
    expect(qml).toMatch(/isOpen: canExpand && \(single \|\| root\.expanded\[modelData\.key\] === true\)/)
    expect(qml).toMatch(/Rectangle \{\s*visible: !group\.single/)
  })

  test("the panel opens on All", () => {
    expect(qml).toMatch(/onOpenedChanged: \{\s*if \(!opened\) return\s*root\.selectedTab = "all"/)
  })

  test("group rows show the model's count, not every listed package", () => {
    expect(qml).toMatch(/text: Model\.groupSummary\(group\.modelData\)/)
    expect(qml).not.toMatch(/String\(g\.packages\.length\)/)
  })
})
