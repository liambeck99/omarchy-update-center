// Pure logic for Update Center: no QML, no clock reads (callers pass `now`
// in epoch seconds), so it runs unchanged under the shell and under bun test.

var SOURCES = [
  { key: "system", label: "System", setting: "checkSystem" },
  { key: "aur", label: "AUR", setting: "checkAur" },
  { key: "mise", label: "mise", setting: "checkMise" },
  { key: "flatpak", label: "Flatpak", setting: "checkFlatpak" },
  { key: "omarchy", label: "Omarchy", setting: "checkOmarchy" },
  { key: "plugins", label: "Plugins", setting: "checkPlugins" }
]

// The panel's tabs, in order. Each one but All is one step of bin/update-all:
// omarchy-update covers system packages, AUR, mise and Omarchy together, so
// they share the System tab and can't be updated apart.
var TABS = [
  { key: "all", label: "All", button: "Update All" },
  { key: "system", label: "System", button: "Run omarchy-update", flag: "--system", sources: ["system", "aur", "mise", "omarchy"] },
  { key: "flatpak", label: "Flatpak", button: "Update Flatpak", flag: "--flatpak", sources: ["flatpak"] },
  { key: "plugins", label: "Plugins", button: "Update Plugins", flag: "--plugins", sources: ["plugins"] }
]

var DAY = 86400
var HOUR = 3600

function parseStatus(text) {
  try {
    var status = JSON.parse(String(text || ""))
    return status && typeof status === "object" && status.sources ? status : null
  } catch (e) {
    return null
  }
}

// Fold a fresh check into the previous one: a source that failed this time
// keeps the packages it last reported, so a flaky network never makes pending
// updates look like they vanished. A partial failure (some plugins checked,
// others unreachable) is a fresh answer for what it did check: its packages
// are used as they are and its error stays shown.
function mergeStatus(previous, next) {
  if (!next) return previous
  if (!previous || !previous.sources) return next
  var merged = Object.assign({}, next, { sources: {} })
  for (var key in next.sources) {
    var fresh = next.sources[key]
    var old = previous.sources[key]
    merged.sources[key] = !fresh.ok && fresh.partial !== true && old && old.packages
      ? Object.assign({}, fresh, { packages: old.packages, stale: true })
      : fresh
  }
  return merged
}

// The sources to draw, in display order, with their pending packages.
function groups(status) {
  if (!status || !status.sources) return []
  var rows = []
  for (var i = 0; i < SOURCES.length; i++) {
    var source = status.sources[SOURCES[i].key]
    if (!source || !source.enabled || !source.available) continue
    var packages = source.packages || []
    rows.push({
      key: SOURCES[i].key,
      label: SOURCES[i].label,
      ok: source.ok,
      // Whether these packages come from this check: a failed source keeps
      // the ones it last reported (see mergeStatus).
      fresh: source.ok === true,
      error: source.error || "",
      packages: packages,
      // What the group row shows: only what an update can clear.
      count: countUpdatable(packages)
    })
  }
  return rows
}

// What a package row shows: a plugin's manifest name (title) when it has one,
// else its name. Display only; updates and links always go by name.
function displayName(pkg) {
  if (!pkg) return ""
  if (typeof pkg.title === "string" && pkg.title.trim() !== "") return pkg.title.trim()
  return typeof pkg.name === "string" ? pkg.name : ""
}

// Whether an update can apply a listed update. omarchy-plugin-update only
// fast-forwards, from origin, so a plugin with commits upstream doesn't have,
// local files the update would overwrite, or no origin remote is listed with a
// note but never counts as waiting.
function updatable(pkg) {
  return !(pkg && (pkg.localEdits === true || pkg.localCommits === true || pkg.localFiles === true || pkg.noOrigin === true))
}

function countUpdatable(packages) {
  var n = 0
  for (var i = 0; i < packages.length; i++) if (updatable(packages[i])) n++
  return n
}

// The waiting total behind the bar count, the headline and "Update All".
function pendingCount(status) {
  var rows = groups(status)
  var total = 0
  for (var i = 0; i < rows.length; i++) total += rows[i].count
  return total
}

// The group row's number, next to its label. Listed plugins that an update
// can't clear show as 0, matching the badge.
function groupSummary(group) {
  var n = group.packages.length > 0 ? String(group.count) : ""
  if (!group.ok) return (n !== "" ? n + " · " : "") + "couldn't check"
  return n !== "" ? n : "up to date"
}

// What the overdue reminder counts: the same, minus shell plugins. Plugins
// still show and count in the badge, but never make you overdue on their own.
function reminderCount(status) {
  return reminderTotal(status, false)
}

function reminderTotal(status, freshOnly) {
  var rows = groups(status)
  var total = 0
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].key === "plugins" || (freshOnly && !rows[i].fresh)) continue
    total += rows[i].count
  }
  return total
}

// Whether to send the reminder now: it's due, and a check that just worked
// found something it counts. A source that failed takes no part: its error
// doesn't hold the reminder back (one plugin or Flatpak remote that fails on
// every check would otherwise stop it for good), and the packages it last
// reported may already be installed, so they can't trigger it on their own.
function shouldNotify(plan, status) {
  return !!(plan && plan.notifyNow) && reminderTotal(status, true) > 0
}

function hasErrors(status) {
  var rows = groups(status)
  for (var i = 0; i < rows.length; i++) if (!rows[i].ok) return true
  return false
}

// Which sources the status script should skip, from the panel's settings.
function skipList(settings) {
  var skip = []
  for (var i = 0; i < SOURCES.length; i++) {
    if (settings && settings[SOURCES[i].setting] === false) skip.push(SOURCES[i].key)
  }
  return skip.join(",")
}

// When to nag. A reminder is only ever sent while updates are waiting and the
// last full upgrade is older than reminderDays; after the first it repeats
// every repeatHours until an upgrade happens.
//
//   state: "unknown" | "current" | "pending" | "overdue"
//   dueAt: when the last update turns overdue (null if unknown)
//   nextReminderAt: when the next notification would fire, or null when none
//                   is scheduled (nothing waiting, or last update unknown)
//   notifyNow: send a notification on this evaluation
function reminderPlan(now, lastUpdate, lastReminder, pending, reminderDays, repeatHours) {
  if (lastUpdate === null || lastUpdate === undefined) {
    return { state: pending > 0 ? "pending" : "unknown", dueAt: null, overdueSeconds: 0, nextReminderAt: null, notifyNow: false }
  }

  var dueAt = lastUpdate + reminderDays * DAY
  var repeat = repeatHours * HOUR
  var overdue = now >= dueAt

  if (pending === 0) {
    return { state: "current", dueAt: dueAt, overdueSeconds: 0, nextReminderAt: null, notifyNow: false }
  }

  if (!overdue) {
    return { state: "pending", dueAt: dueAt, overdueSeconds: 0, nextReminderAt: dueAt, notifyNow: false }
  }

  // A reminder sent before this overdue stretch began belongs to an older
  // update cycle and doesn't count.
  var remindedThisCycle = lastReminder !== null && lastReminder !== undefined && lastReminder >= dueAt
  var notifyNow = !remindedThisCycle || now - lastReminder >= repeat
  return {
    state: "overdue",
    dueAt: dueAt,
    overdueSeconds: now - dueAt,
    nextReminderAt: notifyNow ? now + repeat : lastReminder + repeat,
    notifyNow: notifyNow
  }
}

function plural(n, word) {
  return n + " " + word + (n === 1 ? "" : "s")
}

// "just now", "5 minutes", "3 hours", "10 days": the size of a duration.
function duration(seconds) {
  seconds = Math.max(0, Math.floor(seconds))
  if (seconds < 60) return "under a minute"
  if (seconds < HOUR) return plural(Math.floor(seconds / 60), "minute")
  if (seconds < DAY) return plural(Math.floor(seconds / HOUR), "hour")
  return plural(Math.floor(seconds / DAY), "day")
}

function ago(now, then) {
  if (then === null || then === undefined) return "unknown"
  if (now - then < 60) return "just now"
  return duration(now - then) + " ago"
}

var WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function pad(n) { return n < 10 ? "0" + n : String(n) }

function clock(date) { return pad(date.getHours()) + ":" + pad(date.getMinutes()) }

function startOfDay(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() }

// A future or past moment as people say it: "14:02", "tomorrow 09:14",
// "Tue 4 Nov 09:14". Uses local time.
function when(now, at) {
  var nowDate = new Date(now * 1000)
  var atDate = new Date(at * 1000)
  var days = Math.round((startOfDay(atDate) - startOfDay(nowDate)) / (DAY * 1000))
  if (days === 0) return "today " + clock(atDate)
  if (days === 1) return "tomorrow " + clock(atDate)
  if (days === -1) return "yesterday " + clock(atDate)
  return WEEKDAYS[atDate.getDay()] + " " + atDate.getDate() + " " + MONTHS[atDate.getMonth()] + " " + clock(atDate)
}

function headline(plan, pending) {
  if (plan.state === "overdue") return "Overdue by " + duration(plan.overdueSeconds)
  if (pending > 0) return plural(pending, "update") + " waiting"
  if (plan.state === "unknown") return "No updates waiting"
  return "Up to date"
}

// The panel's reminder row as {label, value}; short enough for one line.
function reminderRow(now, plan) {
  if (plan.nextReminderAt !== null) return { label: "Next reminder", value: when(now, plan.nextReminderAt) }
  if (plan.state === "current" && plan.dueAt !== null && now < plan.dueAt)
    return { label: "Reminders from", value: when(now, plan.dueAt) }
  if (plan.state === "current") return { label: "Reminder", value: "none, nothing waiting" }
  return { label: "Reminder", value: "off, last update unknown" }
}

function notificationBody(now, lastUpdate, pending) {
  return plural(pending, "update") + " waiting · last updated " + ago(now, lastUpdate) + ". Click to update."
}

// Flags for bin/update-all: which kinds of update are actually waiting.
// Single-quote a word for a shell. The update command passes through a shell
// more than once (the launcher re-reads its arguments), so callers quote once
// per shell; this keeps a plugin path with spaces or quotes intact.
function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

// What bin/update-all should run for what's waiting. Plugins and Flatpak have
// their own steps; everything else is covered by omarchy-update (--system).
// With a tab other than All, only that tab's step.
function updateArgs(status, tabKey) {
  var rows = tabGroups(status, tabKey)
  var system = false, plugins = false, flatpak = false
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].count === 0) continue
    if (rows[i].key === "plugins") plugins = true
    else if (rows[i].key === "flatpak") flatpak = true
    else system = true
  }
  var args = []
  if (system) args.push("--system")
  if (plugins) args.push("--plugins")
  if (flatpak) args.push("--flatpak")
  return args
}

function findTab(key) {
  for (var i = 0; i < TABS.length; i++) if (TABS[i].key === key) return TABS[i]
  return TABS[0]
}

// The tabs to show: All, then each tab with a source that's switched on and
// installed, whether or not it has anything waiting, so a missing tab always
// means the source is off or absent, never that the panel lost it.
function tabs(status) {
  var rows = groups(status)
  var shown = []
  for (var i = 0; i < TABS.length; i++) {
    var tab = TABS[i]
    var present = !tab.sources
    for (var j = 0; !present && j < rows.length; j++) present = tab.sources.indexOf(rows[j].key) >= 0
    if (present) shown.push(tab)
  }
  return shown
}

// The groups a tab lists; All (or an unknown key) lists every one.
function tabGroups(status, tabKey) {
  var tab = findTab(tabKey)
  var rows = groups(status)
  if (!tab.sources) return rows
  return rows.filter(function(row) { return tab.sources.indexOf(row.key) >= 0 })
}

function tabPending(status, tabKey) {
  var rows = tabGroups(status, tabKey)
  var total = 0
  for (var i = 0; i < rows.length; i++) total += rows[i].count
  return total
}

// A tab's name, with how many updates it has waiting when there are any.
function tabLabel(status, tab) {
  var n = tabPending(status, tab.key)
  return n > 0 ? tab.label + " " + n : tab.label
}

// Whether a tab holds a single source (Flatpak, Plugins): it lists that
// source's packages straight away, with no group row repeating its name.
function singleSource(tab) {
  return !!(tab && tab.sources && tab.sources.length === 1)
}

// What a tab's button runs when nothing in it is waiting: its own step, and
// for All the system update, as "Update now" did before the tabs.
function tabUpdateArgs(status, tabKey) {
  var args = updateArgs(status, tabKey)
  if (args.length > 0) return args
  return [findTab(tabKey).flag || "--system"]
}

function tooltip(plan, pending, busy) {
  if (busy) return "Updating…"
  return headline(plan, pending)
}

if (typeof module !== "undefined") {
  module.exports = {
    SOURCES: SOURCES, parseStatus: parseStatus, mergeStatus: mergeStatus, groups: groups,
    pendingCount: pendingCount, groupSummary: groupSummary, reminderCount: reminderCount, hasErrors: hasErrors, shouldNotify: shouldNotify, skipList: skipList, reminderPlan: reminderPlan,
    duration: duration, ago: ago, when: when, headline: headline, reminderRow: reminderRow,
    notificationBody: notificationBody, tooltip: tooltip, updateArgs: updateArgs, shellQuote: shellQuote,
    displayName: displayName,
    TABS: TABS, findTab: findTab, tabs: tabs, tabGroups: tabGroups, tabPending: tabPending, tabUpdateArgs: tabUpdateArgs,
    tabLabel: tabLabel, singleSource: singleSource
  }
}
