// The service's decisions, as plain functions: when a check starts, what it
// runs, what an answer from the busy probe means, and when and how to remind.
// Service.qml keeps the state (the panels bind to it) and wires these to its
// timers and processes. No QML and no clock reads (callers pass `now` in epoch
// seconds), so it runs unchanged under the shell and under bun test.

// Seconds.
var STALE_AFTER = 120
var AWAIT_UPDATE_FOR = 120

// Milliseconds, for the timers.
var FIRST_CHECK_DELAY = 45000
var REMINDER_LOOK_EVERY = 600000
var BUSY_POLL_FAST = 3000
var BUSY_POLL_SLOW = 60000

// What a check runs, or null while one is already running: every caller
// (each monitor's panel, the timers, IPC) shares that run.
function checkCommand(running, statusScript, skip) {
  if (running) return null
  return skip ? [statusScript, "--skip", skip] : [statusScript]
}

// Opening the panel checks again, but not more than every couple of minutes.
function isStale(now, lastCheckStartedAt) {
  return now - lastCheckStartedAt > STALE_AFTER
}

function checkInterval(hours) {
  return Math.max(1, hours) * 3600 * 1000
}

// Fast while an update is expected or running, so "Updating…" comes and goes
// promptly; otherwise once a minute.
function busyPollInterval(awaitingUpdate, busy) {
  return awaitingUpdate || busy ? BUSY_POLL_FAST : BUSY_POLL_SLOW
}

function parseBusy(text) {
  try {
    var state = JSON.parse(String(text || "{}"))
    return !!state && state.busy === true
  } catch (e) {
    return false
  }
}

// What the busy probe's answer means:
//   busy: what to show now
//   awaitingUpdate: whether to keep polling fast
//   check: an update just finished (from a panel, a terminal or anywhere
//          else), so look again
function afterBusy(state, isBusy, now) {
  if (state.busy && !isBusy) return { busy: false, awaitingUpdate: false, check: true }
  // The terminal never took the update lock; stop polling fast.
  var gaveUp = state.awaitingUpdate && !isBusy && now - state.awaitingSince > AWAIT_UPDATE_FOR
  return { busy: isBusy, awaitingUpdate: state.awaitingUpdate && !gaveUp, check: false }
}

// The time of the last reminder from the state file, or null.
function parseReminderState(text) {
  try {
    var state = JSON.parse(String(text || "{}"))
    return state && typeof state.lastReminderAt === "number" ? state.lastReminderAt : null
  } catch (e) {
    return null
  }
}

// Whether a reminder may be considered at all: there's a result, the time of
// the last one is known (so a restart doesn't repeat it), and no update is
// running. Whether it's due is Model.shouldNotify's call.
function canRemind(status, reminderStateLoaded, busy) {
  return !!status && reminderStateLoaded === true && busy !== true
}

// Single-quote a word for a shell. The update command passes through a shell
// more than once (the launcher re-reads its arguments), so callers quote once
// per shell; this keeps a plugin path with spaces or quotes intact.
function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

// The floating terminal running bin/update-all with these flags. It passes
// through a shell twice (the launcher re-reads its arguments), so the script
// path is quoted twice.
function updateCommand(updateScript, args) {
  return "omarchy-launch-floating-terminal-with-presentation " + shellQuote(shellQuote(updateScript)) + " " + args.join(" ")
}

// The reminder notification, with Model.notificationBody's text; clicking it
// runs the update. The notification runs the command itself, so the script
// path is quoted once.
function reminderCommand(body, updateScript, args) {
  return [
    "omarchy-notification-send", "-g", "", "-u", "normal",
    "Time to update",
    body,
    "--exec", "omarchy-launch-floating-terminal-with-presentation", shellQuote(updateScript)
  ].concat(args)
}

// Writes when the reminder was sent, so a shell restart doesn't repeat it.
function saveReminderCommand(stateDir, at) {
  return ["sh", "-c", 'mkdir -p "$1" && printf \'{"lastReminderAt":%s}\\n\' "$2" > "$1/state.json"', "sh", stateDir, String(at)]
}

if (typeof module !== "undefined") {
  module.exports = {
    STALE_AFTER: STALE_AFTER, AWAIT_UPDATE_FOR: AWAIT_UPDATE_FOR,
    FIRST_CHECK_DELAY: FIRST_CHECK_DELAY, REMINDER_LOOK_EVERY: REMINDER_LOOK_EVERY,
    BUSY_POLL_FAST: BUSY_POLL_FAST, BUSY_POLL_SLOW: BUSY_POLL_SLOW,
    checkCommand: checkCommand, isStale: isStale, checkInterval: checkInterval, busyPollInterval: busyPollInterval,
    parseBusy: parseBusy, afterBusy: afterBusy, parseReminderState: parseReminderState, canRemind: canRemind,
    shellQuote: shellQuote, updateCommand: updateCommand, reminderCommand: reminderCommand, saveReminderCommand: saveReminderCommand
  }
}
