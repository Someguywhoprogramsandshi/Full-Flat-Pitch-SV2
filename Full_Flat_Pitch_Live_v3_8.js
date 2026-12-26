/**
 * Full Flat Pitch - Live v3.8
 * For Synthesizer V Studio 2 Pro (pitch-control curves require 2.1.0+).
 *
 * Design:
 * - Creates one editable PitchControlCurve per note.
 * - Curves cover each note from onset to end.
 * - The first note starts exactly on its written pitch; the last note
 *   ends exactly on its written pitch. No group-edge overshoot is added.
 * - Optional adjacent-note transitions use a fixed duration in seconds,
 *   converted through the project's TimeAxis so note lengths do not change
 *   the transition duration. Very short notes are safely capped.
 * - Both sides of a note boundary use the same requested duration.
 * - Optional sine or triangle vibrato supports configurable depth, rate, delay,
 *   fade-in and fade-out.
 * - A lightweight background poll checks for new notes and note geometry changes.
 * - Pitch-curve references are cached to avoid repeated full-list searches.
 * - When a note is resized, its curve is rebuilt or retimed to end exactly at the new duration.
 * - Untouched generated curves are rebuilt after note resizing.
 * - A separate lightweight selected-curve guard runs after pitch-curve edits.
 *   If a hand-edited curve no longer spans its note, it restores only missing
 *   boundary points and holds the nearest manual pitch value at those edges.
 * - Selected curves are snapshotted immediately after the user releases them,
 *   rather than waiting for the slower whole-group audit.
 *
 * Important:
 * - This script does NOT call Note#setAttributes or setPitchAutoMode.
 * - Checking "Remove existing pitch controls" deletes all pitch-control
 *   objects in the target group on initial setup. Make a project copy first.
 */

function getClientInfo() {
    return {
        name: "Full Flat Pitch - Live v3.8",
        category: "Pitch",
        author: "ALilBitOfMusic",
        versionNumber: 380,
        minEditorVersion: 0x020100
    };
}

var NOTE_DATA_KEY = "ffp_live_v3_8_note";
var CURVE_DATA_KEY = "ffp_live_v3_8_curve";

// Performance settings: light geometry checks run about once per second.
// Full pitch-point audits run less often because getPoints() copies arrays.
var POLL_INTERVAL_MS = 900;
var MANUAL_AUDIT_INTERVAL_MS = 4500;
var RESIZE_STABLE_POLLS = 2;
var RESIZE_SETTLE_MS = 650;
var pendingGeometryChanges = {};
var curveCache = {};
var lastManualAuditTime = 0;

var watchedGroup = null;
var watchedProject = null;
var timeAxis = null;
var settings = null;
var watcherActive = false;
var tokenCounter = 0;
var lastWatcherWarning = "";

// Selected pitch curves get a small, independent post-edit coverage check.
// This loop is cheap when nothing is selected and avoids scanning every curve.
var PITCH_EDIT_GUARD_INTERVAL_MS = 250;
var RECENT_PITCH_EDIT_GRACE_MS = 1800;
var recentlySelectedCurveTokens = {};

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
}

function smoothStep(value) {
    var x = clamp(value, 0, 1);
    return x * x * (3 - 2 * x);
}

function nearlyEqual(a, b) {
    // SynthV may quantize curve points on write/read.
    return Math.abs(a - b) <= 0.0001;
}

function arraysEqual(a, b) {
    var i;
    if (!a || !b || a.length !== b.length) {
        return false;
    }
    for (i = 0; i < a.length; i++) {
        if (!a[i] || !b[i] ||
            !nearlyEqual(a[i][0], b[i][0]) ||
            !nearlyEqual(a[i][1], b[i][1])) {
            return false;
        }
    }
    return true;
}

function makeToken() {
    tokenCounter++;
    return String(Math.floor(Math.random() * 1000000000)) + "_" +
        String(tokenCounter);
}

function getCurrentGroupTarget() {
    var editor = SV.getMainEditor();
    var reference;
    if (!editor) {
        return null;
    }
    reference = editor.getCurrentGroup();
    if (!reference) {
        return null;
    }
    if (typeof reference.getTarget === "function") {
        return reference.getTarget();
    }
    return reference;
}

function getEditorSelection() {
    var editor = SV.getMainEditor();
    if (!editor || typeof editor.getSelection !== "function") {
        return null;
    }
    return editor.getSelection();
}

function hasUnfinishedEditorEdits() {
    var selection = getEditorSelection();
    if (!selection) {
        return false;
    }
    if (selection && typeof selection.hasUnfinishedEdits === "function") {
        return selection.hasUnfinishedEdits();
    }
    return false;
}

function getNoteState(note) {
    return {
        onset: note.getOnset(),
        duration: note.getDuration(),
        pitch: note.getPitch()
    };
}

function noteStateChanged(note, oldState) {
    var current;
    if (!oldState) {
        return true;
    }
    current = getNoteState(note);
    return !nearlyEqual(current.onset, oldState.onset) ||
        !nearlyEqual(current.duration, oldState.duration) ||
        !nearlyEqual(current.pitch, oldState.pitch);
}

function getAdjacentNote(group, index, direction) {
    var otherIndex = index + direction;
    var note;
    var other;
    var noteStart;
    var noteEnd;
    var otherStart;
    var otherEnd;
    var gap;

    if (otherIndex < 0 || otherIndex >= group.getNumNotes()) {
        return null;
    }

    note = group.getNote(index);
    other = group.getNote(otherIndex);
    noteStart = note.getOnset();
    noteEnd = noteStart + note.getDuration();
    otherStart = other.getOnset();
    otherEnd = otherStart + other.getDuration();

    // Only treat notes that touch or overlap as adjacent for pitch glides.
    // A real rest remains a rest; the script will not glide across it.
    if (direction < 0) {
        gap = noteStart - otherEnd;
    } else {
        gap = otherStart - noteEnd;
    }
    if (Math.abs(gap) > 1.0) {
        return null;
    }
    return other;
}

function noteTempoSeconds(onset, duration) {
    var startSeconds;
    var endSeconds;
    if (!timeAxis ||
        typeof timeAxis.getSecondsFromBlick !== "function") {
        return 0;
    }
    startSeconds = timeAxis.getSecondsFromBlick(onset);
    endSeconds = timeAxis.getSecondsFromBlick(onset + duration);
    return Math.max(0, endSeconds - startSeconds);
}

function blicksForSecondsAt(onsetBlick, seconds) {
    var startSeconds;
    var endBlick;
    if (!timeAxis ||
        typeof timeAxis.getSecondsFromBlick !== "function" ||
        typeof timeAxis.getBlickFromSeconds !== "function") {
        return 0;
    }
    startSeconds = timeAxis.getSecondsFromBlick(onsetBlick);
    endBlick = timeAxis.getBlickFromSeconds(startSeconds + seconds);
    return Math.max(0, endBlick - onsetBlick);
}

function vibratoValue(noteOnset, localBlick, noteSeconds) {
    var elapsedSeconds;
    var startSeconds;
    var fadeIn;
    var fadeOut;
    var attack;
    var release;
    var envelope;
    var phase;
    var cycle;
    var wave;

    if (!settings.vibratoEnabled || !timeAxis ||
        typeof timeAxis.getSecondsFromBlick !== "function") {
        return 0;
    }

    elapsedSeconds = timeAxis.getSecondsFromBlick(noteOnset + localBlick) -
        timeAxis.getSecondsFromBlick(noteOnset);
    startSeconds = noteSeconds * settings.vibratoDelayPercent / 100;
    if (elapsedSeconds < startSeconds || elapsedSeconds >= noteSeconds) {
        return 0;
    }

    fadeIn = settings.vibratoFadeInMs / 1000;
    fadeOut = settings.vibratoFadeOutMs / 1000;
    attack = fadeIn <= 0 ? 1 : smoothStep((elapsedSeconds - startSeconds) / fadeIn);
    release = fadeOut <= 0 ? 1 : smoothStep((noteSeconds - elapsedSeconds) / fadeOut);
    envelope = Math.min(attack, release);

    phase = (elapsedSeconds - startSeconds) * settings.vibratoRateHz;
    cycle = phase - Math.floor(phase);
    if (settings.vibratoWaveform === 1) {
        // Continuous triangle wave: sharper than sine, still fade-enveloped.
        wave = 1 - 4 * Math.abs(cycle - 0.5);
    } else {
        wave = Math.sin(2 * Math.PI * phase);
    }

    return (settings.vibratoDepthCents / 100) * wave * envelope;
}

function getBaseTransitionOffset(localBlick, duration, leftOffset, rightOffset,
        leftLength, rightLength) {
    var value = 0;
    if (leftLength > 0 && localBlick < leftLength) {
        value += leftOffset *
            (1 - smoothStep(localBlick / leftLength));
    }
    if (rightLength > 0 && localBlick > duration - rightLength) {
        value += rightOffset * smoothStep(
            (localBlick - (duration - rightLength)) / rightLength
        );
    }
    return value;
}

function addUniqueTime(times, value) {
    // Appending is cheap; sort/deduplicate once after all samples are added.
    // Reject values outside the note, allowing tiny time-axis rounding error.
    if (value >= -0.0001) {
        times.push(value);
    }
}

function buildCurvePoints(group, index) {
    var note = group.getNote(index);
    var onset = note.getOnset();
    var duration = note.getDuration();
    var pitch = note.getPitch();
    var previous = getAdjacentNote(group, index, -1);
    var next = getAdjacentNote(group, index, 1);
    var leftOffset = 0;
    var rightOffset = 0;
    var leftLength = 0;
    var rightLength = 0;
    var requestedTransitionBlicks = settings.transitionsEnabled ?
        blicksForSecondsAt(onset, settings.transitionSeconds) : 0;
    var noteSeconds;
    var noteStartSeconds;
    var startVibratoSeconds;
    var activeVibratoSeconds;
    var vibratoSamples;
    var times = [];
    var points = [];
    var i;
    var t;
    var baseOffset;
    var vibratoOffset;

    if (duration <= 0) {
        return null;
    }

    if (previous && requestedTransitionBlicks > 0) {
        leftOffset = (previous.getPitch() - pitch) / 2;
        leftLength = Math.min(requestedTransitionBlicks, duration * 0.40);
    }
    if (next && requestedTransitionBlicks > 0) {
        rightOffset = (next.getPitch() - pitch) / 2;
        rightLength = Math.min(requestedTransitionBlicks, duration * 0.40);
    }

    // Transition-only curves need just a handful of samples, not hundreds.
    addUniqueTime(times, 0);
    addUniqueTime(times, duration);
    if (leftLength > 0) {
        for (i = 1; i <= 4; i++) {
            addUniqueTime(times, leftLength * i / 4);
        }
    }
    if (rightLength > 0) {
        for (i = 0; i < 4; i++) {
            addUniqueTime(times, duration - rightLength + rightLength * i / 4);
        }
    }

    noteSeconds = noteTempoSeconds(onset, duration);
    if (settings.vibratoEnabled && noteSeconds > 0 &&
        typeof timeAxis.getBlickFromSeconds === "function") {
        noteStartSeconds = timeAxis.getSecondsFromBlick(onset);
        startVibratoSeconds = noteSeconds * settings.vibratoDelayPercent / 100;
        activeVibratoSeconds = Math.max(0, noteSeconds - startVibratoSeconds);
        // 12 samples per cycle is enough for a smooth editable vibrato curve.
        // Cap protects very long notes and keeps the script responsive.
        vibratoSamples = Math.min(600, Math.max(1,
            Math.ceil(activeVibratoSeconds * settings.vibratoRateHz * 12)));
        for (i = 0; i <= vibratoSamples; i++) {
            t = startVibratoSeconds + activeVibratoSeconds * i / vibratoSamples;
            addUniqueTime(times,
                timeAxis.getBlickFromSeconds(noteStartSeconds + t) - onset);
        }
        // Add explicit fade points so the envelope starts and ends cleanly.
        addUniqueTime(times, timeAxis.getBlickFromSeconds(
            noteStartSeconds + startVibratoSeconds) - onset);
        addUniqueTime(times, timeAxis.getBlickFromSeconds(
            noteStartSeconds + Math.min(noteSeconds,
                startVibratoSeconds + settings.vibratoFadeInMs / 1000)) - onset);
        addUniqueTime(times, timeAxis.getBlickFromSeconds(
            noteStartSeconds + Math.max(startVibratoSeconds,
                noteSeconds - settings.vibratoFadeOutMs / 1000)) - onset);
    }

    times.sort(function (a, b) { return a - b; });
    var uniqueTimes = [];
    for (i = 0; i < times.length; i++) {
        t = clamp(times[i], 0, duration);
        if (uniqueTimes.length === 0 ||
            Math.abs(t - uniqueTimes[uniqueTimes.length - 1]) > 0.0001) {
            uniqueTimes.push(t);
        }
    }
    times = uniqueTimes;
    if (times.length === 0 || times[0] > 0.0001) {
        times.unshift(0);
    }
    if (times[times.length - 1] < duration - 0.0001) {
        times.push(duration);
    }
    points = [];
    for (i = 0; i < times.length; i++) {
        t = clamp(times[i], 0, duration);
        baseOffset = getBaseTransitionOffset(
            t, duration, leftOffset, rightOffset, leftLength, rightLength
        );
        vibratoOffset = vibratoValue(onset, t, noteSeconds);
        points.push([t, baseOffset + vibratoOffset]);
    }

    // Exact written-pitch anchoring at outer group edges.
    if (!previous) { points[0][1] = 0; }
    if (!next) { points[points.length - 1][1] = 0; }
    points[0][0] = 0;
    points[points.length - 1][0] = duration;
    return points;
}

function rebuildCurveCache(group) {
    var i;
    var curve;
    var data;
    curveCache = {};
    for (i = 0; i < group.getNumPitchControls(); i++) {
        curve = group.getPitchControl(i);
        if (!curve || typeof curve.getScriptData !== "function") {
            continue;
        }
        data = curve.getScriptData(CURVE_DATA_KEY);
        if (data && data.token) {
            curveCache[String(data.token)] = curve;
        }
    }
}

function findCurveByToken(group, token) {
    var key = String(token);
    var curve = curveCache[key];
    var i;
    var data;
    if (curve) {
        try {
            data = curve.getScriptData(CURVE_DATA_KEY);
            if (data && data.token === token) {
                return curve;
            }
        } catch (e) {
            delete curveCache[key];
        }
    }
    // Slow fallback is used only for cache misses, never for every note scan.
    for (i = 0; i < group.getNumPitchControls(); i++) {
        curve = group.getPitchControl(i);
        if (curve && typeof curve.getScriptData === "function") {
            data = curve.getScriptData(CURVE_DATA_KEY);
            if (data && data.token === token) {
                curveCache[key] = curve;
                return curve;
            }
        }
    }
    return null;
}

function writeNewCurve(group, note, points, token) {
    var curve = SV.create("PitchControlCurve");
    var state = getNoteState(note);
    var curveData = {
        token: token,
        position: state.onset,
        pitch: state.pitch,
        duration: state.duration,
        generatedPoints: points,
        manual: false
    };

    curve.setPosition(state.onset);
    curve.setPitch(state.pitch);
    curve.setPoints(points);
    curveData.generatedPoints = clonePoints(curve.getPoints());
    curve.setScriptData(CURVE_DATA_KEY, curveData);

    note.setScriptData(NOTE_DATA_KEY, {
        version: 380,
        token: token,
        state: state
    });
    group.addPitchControl(curve);
    curveCache[String(token)] = curve;
}

function interpolateCurvePoints(points, time) {
    var i;
    var left;
    var right;
    var ratio;

    if (!points || points.length === 0) {
        return 0;
    }
    if (time <= points[0][0]) {
        return points[0][1];
    }
    for (i = 1; i < points.length; i++) {
        right = points[i];
        if (time <= right[0]) {
            left = points[i - 1];
            if (nearlyEqual(right[0], left[0])) {
                return right[1];
            }
            ratio = (time - left[0]) / (right[0] - left[0]);
            return left[1] + (right[1] - left[1]) * ratio;
        }
    }
    return points[points.length - 1][1];
}

function retimeManualCurvePoints(points, oldDuration, newDuration) {
    var endReference;
    var endValue;
    var result = [];
    var i;
    var point;
    var hasStart = false;

    if (!points || points.length === 0) {
        return [[0, 0], [newDuration, 0]];
    }

    // When extending, hold the old endpoint value flat across the added tail.
    // When shortening, interpolate the curve at the new note end and crop the rest.
    endReference = newDuration > oldDuration ? oldDuration : newDuration;
    endValue = interpolateCurvePoints(points, endReference);

    for (i = 0; i < points.length; i++) {
        point = points[i];
        if (point[0] < -0.000001 || point[0] < endReference - 0.000001) {
            result.push([point[0], point[1]]);
        }
    }

    // Ensure the curve explicitly covers the note's start and end.
    for (i = 0; i < result.length; i++) {
        if (nearlyEqual(result[i][0], 0)) {
            hasStart = true;
            break;
        }
    }
    if (!hasStart) {
        result.push([0, interpolateCurvePoints(points, 0)]);
    }

    result.push([endReference, endValue]);
    if (newDuration > oldDuration + 0.000001) {
        result.push([newDuration, endValue]);
    } else if (!nearlyEqual(newDuration, endReference)) {
        result.push([newDuration, endValue]);
    }

    result.sort(function (a, b) { return a[0] - b[0]; });

    // Collapse duplicate timestamps, preferring the final endpoint value.
    var compact = [];
    for (i = 0; i < result.length; i++) {
        point = result[i];
        if (compact.length > 0 && nearlyEqual(compact[compact.length - 1][0], point[0])) {
            compact[compact.length - 1][1] = point[1];
        } else {
            compact.push(point);
        }
    }
    return compact;
}

function setCurveAndMetadata(curve, note, points, token, manual) {
    var state = getNoteState(note);
    curve.setPosition(state.onset);
    curve.setPitch(state.pitch);
    curve.setPoints(points);
    var acceptedPoints = clonePoints(curve.getPoints());
    curve.setScriptData(CURVE_DATA_KEY, {
        token: token,
        position: state.onset,
        pitch: state.pitch,
        duration: state.duration,
        generatedPoints: manual ? null : acceptedPoints,
        manual: manual === true,
        manualPoints: manual ? acceptedPoints : null,
        manualPosition: manual ? state.onset : null,
        manualPitch: manual ? state.pitch : null
    });
    curveCache[String(token)] = curve;
    note.setScriptData(NOTE_DATA_KEY, {
        version: 380,
        token: token,
        state: state
    });
}

function rebuildGeneratedCurve(group, index, noteData, curve) {
    var note = group.getNote(index);
    var points = buildCurvePoints(group, index);
    if (!points) {
        return false;
    }
    setCurveAndMetadata(curve, note, points, noteData.token, false);
    return true;
}

function clonePoints(points) {
    var copy = [];
    var i;
    if (!points) {
        return copy;
    }
    for (i = 0; i < points.length; i++) {
        copy.push([Number(points[i][0]), Number(points[i][1])]);
    }
    return copy;
}

function curveCoversNote(curve, note) {
    var points = curve.getPoints();
    var duration = note.getDuration();
    if (!points || points.length < 2) {
        return false;
    }
    return nearlyEqual(curve.getPosition(), note.getOnset()) &&
        nearlyEqual(curve.getPitch(), note.getPitch()) &&
        points[0][0] <= 0.000001 &&
        points[points.length - 1][0] >= duration - 0.5;
}

function saveCurveData(curve, data) {
    curve.setScriptData(CURVE_DATA_KEY, data);
}

/*
 * Detect hand edits continuously, while note geometry is stable.
 * This is essential: if SynthV adjusts the pitch curve as part of a note
 * resize, that host-side adjustment must not be mistaken for a user edit.
 * We snapshot manual points before a later resize and use that snapshot
 * when extending/cropping the manually tuned curve.
 */
function auditManualCurve(note, noteData, curve, curveData) {
    var points;
    if (!curveData || !noteData || noteStateChanged(note, noteData.state)) {
        return;
    }
    points = clonePoints(curve.getPoints());
    if (curveData.manual === true) {
        if (!arraysEqual(points, curveData.manualPoints)) {
            curveData.manualPoints = points;
            curveData.manualPosition = curve.getPosition();
            curveData.manualPitch = curve.getPitch();
            curveData.duration = note.getDuration();
            saveCurveData(curve, curveData);
        }
        // The slower safety audit also repairs coverage for curves that were
        // edited without being selected as a whole curve in the UI.
        ensureCurveCoversNote(note, curve, curveData);
        return;
    }
    if (!arraysEqual(points, curveData.generatedPoints) ||
        !nearlyEqual(curve.getPosition(), curveData.position) ||
        !nearlyEqual(curve.getPitch(), curveData.pitch)) {
        curveData.manual = true;
        curveData.manualPoints = points;
        curveData.manualPosition = curve.getPosition();
        curveData.manualPitch = curve.getPitch();
        curveData.duration = note.getDuration();
        saveCurveData(curve, curveData);
    }
    ensureCurveCoversNote(note, curve, curveData);
}

function valueAtCurveEdge(curve, points, relativeTime) {
    // Keep the nearest manual endpoint value when extending beyond the
    // existing drawn range. Inside the curve, use SynthV's own interpolator.
    if (!points || points.length === 0) {
        return 0;
    }
    if (relativeTime <= points[0][0]) {
        return points[0][1];
    }
    if (relativeTime >= points[points.length - 1][0]) {
        return points[points.length - 1][1];
    }
    if (curve && typeof curve.getValueAt === "function") {
        try {
            return curve.getValueAt(relativeTime);
        } catch (e) {
            // Fall through to linear interpolation for older hosts.
        }
    }
    return interpolateCurvePoints(points, relativeTime);
}

function findNoteByToken(group, token) {
    var i;
    var note;
    var data;
    for (i = 0; i < group.getNumNotes(); i++) {
        note = group.getNote(i);
        data = note.getScriptData(NOTE_DATA_KEY);
        if (data && data.token === token) {
            return note;
        }
    }
    return null;
}

function snapshotSelectedManualCurve(note, noteData, curve) {
    var curveData = curve.getScriptData(CURVE_DATA_KEY);
    var points = clonePoints(curve.getPoints());
    var changed;
    if (!curveData || !noteData) {
        return curveData;
    }

    if (curveData.manual === true) {
        changed = !arraysEqual(points, curveData.manualPoints) ||
            !nearlyEqual(curve.getPosition(), curveData.manualPosition) ||
            !nearlyEqual(curve.getPitch(), curveData.manualPitch);
        if (changed) {
            curveData.manualPoints = points;
            curveData.manualPosition = curve.getPosition();
            curveData.manualPitch = curve.getPitch();
            curveData.duration = note.getDuration();
            saveCurveData(curve, curveData);
        }
        return curveData;
    }

    changed = !arraysEqual(points, curveData.generatedPoints) ||
        !nearlyEqual(curve.getPosition(), curveData.position) ||
        !nearlyEqual(curve.getPitch(), curveData.pitch);
    if (changed) {
        // A selected curve that differs from our last generated version is
        // considered a deliberate user edit. Snapshot it immediately, rather
        // than waiting for the slower whole-group audit interval.
        curveData.manual = true;
        curveData.manualPoints = points;
        curveData.manualPosition = curve.getPosition();
        curveData.manualPitch = curve.getPitch();
        curveData.duration = note.getDuration();
        saveCurveData(curve, curveData);
    }
    return curveData;
}

/**
 * Re-anchor a curve to the exact written note center.
 * PitchControlCurve points are relative to the curve anchor. When a user
 * drags the anchor, the visible contour can become offset from the note's
 * center line. Convert every point through absolute time/pitch coordinates,
 * then re-express it relative to the note onset and written MIDI pitch.
 * This preserves the audible contour while making the anchor itself exact.
 */
function alignCurveAnchorToNote(note, curve, points) {
    var oldPosition = curve.getPosition();
    var oldPitch = curve.getPitch();
    var newPosition = note.getOnset();
    var newPitch = note.getPitch();
    var result = [];
    var i;
    for (i = 0; i < points.length; i++) {
        result.push([
            (oldPosition + points[i][0]) - newPosition,
            (oldPitch + points[i][1]) - newPitch
        ]);
    }
    result.sort(function (a, b) { return a[0] - b[0]; });
    curve.setPosition(newPosition);
    curve.setPitch(newPitch);
    return result;
}

function ensureCurveCoversNote(note, curve, curveData) {
    var points = clonePoints(curve.getPoints());
    var anchorPosition = curve.getPosition();
    var relativeStart = note.getOnset() - anchorPosition;
    var relativeEnd = note.getOnset() + note.getDuration() - anchorPosition;
    var firstTime;
    var lastTime;
    var startValue;
    var endValue;
    var changed = false;
    var output = [];
    var compact = [];
    var i;
    var point;
    var anchorChanged;

    if (!curveData || note.getDuration() <= 0) {
        return false;
    }
    anchorChanged = !nearlyEqual(anchorPosition, note.getOnset()) ||
        !nearlyEqual(curve.getPitch(), note.getPitch());
    if (anchorChanged) {
        points = alignCurveAnchorToNote(note, curve, points);
        anchorPosition = note.getOnset();
        relativeStart = 0;
        relativeEnd = note.getDuration();
        changed = true;
    }
    if (points.length === 0) {
        points = [[relativeStart, 0], [relativeEnd, 0]];
        changed = true;
    } else {
        firstTime = points[0][0];
        lastTime = points[points.length - 1][0];
        if (firstTime > relativeStart + 0.01) {
            startValue = valueAtCurveEdge(curve, points, relativeStart);
            output.push([relativeStart, startValue]);
            changed = true;
        }
        for (i = 0; i < points.length; i++) {
            output.push([points[i][0], points[i][1]]);
        }
        if (lastTime < relativeEnd - 0.01) {
            endValue = valueAtCurveEdge(curve, points, relativeEnd);
            output.push([relativeEnd, endValue]);
            changed = true;
        }
        if (!changed) {
            return false;
        }
        output.sort(function (a, b) { return a[0] - b[0]; });
        for (i = 0; i < output.length; i++) {
            point = output[i];
            if (compact.length > 0 && nearlyEqual(compact[compact.length - 1][0], point[0])) {
                compact[compact.length - 1][1] = point[1];
            } else {
                compact.push(point);
            }
        }
        points = compact;
    }

    // Commit only after the user releases the edit. Boundary points hold the
    // nearest edited pitch, preventing any uncovered section from reverting
    // to generated/automatic pitch. All interior user points remain intact.
    watchedProject.newUndoRecord();
    curve.setPoints(points);
    points = clonePoints(curve.getPoints());

    curveData.position = note.getOnset();
    curveData.pitch = note.getPitch();
    curveData.duration = note.getDuration();
    if (curveData.manual === true) {
        curveData.manualPoints = points;
        curveData.manualPosition = curve.getPosition();
        curveData.manualPitch = curve.getPitch();
    } else {
        curveData.generatedPoints = points;
    }
    saveCurveData(curve, curveData);
    return true;
}

function scanSelectedPitchControls() {
    var selection;
    var selected = [];
    var touched = {};
    var now = new Date().getTime();
    var i;
    var curve;
    var curveData;
    var token;
    var note;

    if (!watcherActive || !watchedGroup) {
        return;
    }

    try {
        selection = getEditorSelection();
        // Never write curve points while the user is dragging. Once the drag
        // ends, the selected-curve guard runs independently of the slower scan.
        if (selection && typeof selection.hasUnfinishedEdits === "function" &&
            selection.hasUnfinishedEdits()) {
            SV.setTimeout(PITCH_EDIT_GUARD_INTERVAL_MS, scanSelectedPitchControls);
            return;
        }

        if (selection && typeof selection.getSelectedPitchControls === "function") {
            selected = selection.getSelectedPitchControls() || [];
        }

        for (i = 0; i < selected.length; i++) {
            curve = selected[i];
            if (!curve || typeof curve.getPoints !== "function" ||
                typeof curve.getScriptData !== "function") {
                continue;
            }
            curveData = curve.getScriptData(CURVE_DATA_KEY);
            if (!curveData || !curveData.token) {
                continue;
            }
            token = String(curveData.token);
            touched[token] = true;
            recentlySelectedCurveTokens[token] = now;
            note = findNoteByToken(watchedGroup, curveData.token);
            if (!note) {
                continue;
            }
            curveData = snapshotSelectedManualCurve(
                note,
                note.getScriptData(NOTE_DATA_KEY),
                curve
            );
            ensureCurveCoversNote(note, curve, curveData);
        }

        // Keep a short grace window after deselection. This catches quick
        // select-edit-deselect gestures without polling every curve in the group.
        for (token in recentlySelectedCurveTokens) {
            if (!recentlySelectedCurveTokens.hasOwnProperty(token)) {
                continue;
            }
            if (now - recentlySelectedCurveTokens[token] > RECENT_PITCH_EDIT_GRACE_MS) {
                delete recentlySelectedCurveTokens[token];
                continue;
            }
            if (touched[token]) {
                continue;
            }
            curve = curveCache[token];
            if (!curve) {
                continue;
            }
            curveData = curve.getScriptData(CURVE_DATA_KEY);
            if (!curveData || !curveData.token) {
                continue;
            }
            note = findNoteByToken(watchedGroup, curveData.token);
            if (!note) {
                continue;
            }
            curveData = snapshotSelectedManualCurve(
                note,
                note.getScriptData(NOTE_DATA_KEY),
                curve
            );
            ensureCurveCoversNote(note, curve, curveData);
        }
    } catch (guardError) {
        SV.print("Full Flat Pitch pitch-edit guard: " + String(guardError));
    }

    if (watcherActive) {
        SV.setTimeout(PITCH_EDIT_GUARD_INTERVAL_MS, scanSelectedPitchControls);
    }
}

function updateGeneratedNeighborCurve(group, index) {
    var note;
    var noteData;
    var curve;
    var curveData;
    if (index < 0 || index >= group.getNumNotes()) {
        return false;
    }
    note = group.getNote(index);
    noteData = note.getScriptData(NOTE_DATA_KEY);
    if (!noteData || !noteData.token || noteStateChanged(note, noteData.state)) {
        return false;
    }
    curve = findCurveByToken(group, noteData.token);
    if (!curve) {
        return false;
    }
    curveData = curve.getScriptData(CURVE_DATA_KEY);
    if (!curveData || curveData.manual === true) {
        return false;
    }
    return rebuildGeneratedCurve(group, index, noteData, curve);
}

function synchronizeChangedNote(group, index) {
    var note = group.getNote(index);
    var noteData = note.getScriptData(NOTE_DATA_KEY);
    var curve;
    var curveData;
    var oldDuration;
    var newDuration;
    var originalPoints;
    var adjustedPoints;
    var wasManual;

    if (!noteData || !noteData.token) {
        return processNewNote(group, index);
    }

    curve = findCurveByToken(group, noteData.token);
    if (!curve) {
        return processNewNote(group, index);
    }

    curveData = curve.getScriptData(CURVE_DATA_KEY);
    wasManual = !!(curveData && curveData.manual === true);

    if (!wasManual) {
        // A curve that was generated by this script is always regenerated
        // after note geometry settles. We intentionally do NOT infer manual
        // tuning from curve differences observed during a resize, because
        // SynthV may itself adjust points while changing the note length.
        if (!rebuildGeneratedCurve(group, index, noteData, curve)) {
            return false;
        }
    } else {
        // Use the last stable manual snapshot, not the current points: the
        // host may have changed those points as a side-effect of resizing.
        originalPoints = curveData.manualPoints || curve.getPoints();
        oldDuration = curveData.duration;
        if (typeof oldDuration !== "number" || oldDuration <= 0) {
            oldDuration = noteData.state ? noteData.state.duration : note.getDuration();
        }
        newDuration = note.getDuration();
        adjustedPoints = retimeManualCurvePoints(
            originalPoints,
            oldDuration,
            newDuration
        );
        setCurveAndMetadata(curve, note, adjustedPoints, noteData.token, true);
        curveData = curve.getScriptData(CURVE_DATA_KEY);
        curveData.manualPoints = clonePoints(adjustedPoints);
        curveData.manualPosition = note.getOnset();
        curveData.manualPitch = note.getPitch();
        curveData.duration = newDuration;
        saveCurveData(curve, curveData);
    }

    // Refresh untouched neighboring generated curves; preserve manual ones.
    updateGeneratedNeighborCurve(group, index - 1);
    updateGeneratedNeighborCurve(group, index + 1);
    return curveCoversNote(curve, note);
}

function queueGeometryChange(token, state) {
    var key = String(token);
    var now = new Date().getTime();
    var pending = pendingGeometryChanges[key];
    if (!pending || !sameState(pending.state, state)) {
        pendingGeometryChanges[key] = {
            state: state,
            firstSeen: now,
            stablePolls: 1
        };
    } else {
        pending.stablePolls++;
    }
    return pendingGeometryChanges[key];
}

function sameState(a, b) {
    return !!a && !!b &&
        nearlyEqual(a.onset, b.onset) &&
        nearlyEqual(a.duration, b.duration) &&
        nearlyEqual(a.pitch, b.pitch);
}

function clearPendingGeometry(token) {
    delete pendingGeometryChanges[String(token)];
}

function processNewNote(group, index) {
    var note = group.getNote(index);
    var token = makeToken();
    var points = buildCurvePoints(group, index);

    if (!points) {
        return false;
    }

    writeNewCurve(group, note, points, token);
    updateGeneratedNeighborCurve(group, index - 1);
    updateGeneratedNeighborCurve(group, index + 1);
    return true;
}

function clearAllPitchControls(group) {
    var i;
    for (i = group.getNumPitchControls() - 1; i >= 0; i--) {
        group.removePitchControl(i);
    }
    curveCache = {};
}

function resetOwnNoteMarkers(group) {
    var i;
    var note;
    for (i = 0; i < group.getNumNotes(); i++) {
        note = group.getNote(i);
        if (note.hasScriptData(NOTE_DATA_KEY)) {
            note.removeScriptData(NOTE_DATA_KEY);
        }
    }
}

function initializeGroup() {
    var i;
    var count = 0;
    if (hasUnfinishedEditorEdits()) {
        SV.setTimeout(300, initializeGroup);
        return;
    }

    watchedProject.newUndoRecord();
    if (settings.clearExistingPitchControls) {
        clearAllPitchControls(watchedGroup);
    }
    resetOwnNoteMarkers(watchedGroup);
    pendingGeometryChanges = {};
    rebuildCurveCache(watchedGroup);
    lastManualAuditTime = 0;

    for (i = 0; i < watchedGroup.getNumNotes(); i++) {
        if (processNewNote(watchedGroup, i)) {
            count++;
        }
    }

    watcherActive = true;
    SV.showMessageBox(
        "Full Flat Pitch - Live v3.8",
        "Set up " + count + " notes.\n\n" +
        "Live monitoring is active. Note edits are checked in the background. " +
        "Selected pitch curves get a faster coverage check after you release a drag, so uncovered note sections do not fall back to generated pitch."
    );
    SV.setTimeout(POLL_INTERVAL_MS, scanForNewNotes);
    SV.setTimeout(PITCH_EDIT_GUARD_INTERVAL_MS, scanSelectedPitchControls);
}

function scanForNewNotes() {
    var i;
    var note;
    var noteData;
    var seenTokens = {};
    var newIndices = [];
    var changedIndices = [];
    var token;
    var state;
    var pending;
    var now;
    var errors = [];
    var curve;
    var curveData;

    if (!watcherActive || !watchedGroup) {
        return;
    }

    try {
        if (hasUnfinishedEditorEdits()) {
            SV.setTimeout(POLL_INTERVAL_MS, scanForNewNotes);
            return;
        }

        now = new Date().getTime();
        // Lightweight scan: only note geometry and per-note marker data.
        // Cached curve references avoid repeatedly searching all pitch controls.
        for (i = 0; i < watchedGroup.getNumNotes(); i++) {
            note = watchedGroup.getNote(i);
            noteData = note.getScriptData(NOTE_DATA_KEY);
            if (noteData && noteData.token) {
                token = noteData.token;
                if (seenTokens[token]) {
                    note.removeScriptData(NOTE_DATA_KEY);
                    noteData = null;
                } else {
                    seenTokens[token] = true;
                }
            }
            if (!noteData || !noteData.token) {
                newIndices.push(i);
                continue;
            }
            state = getNoteState(note);
            if (!sameState(state, noteData.state)) {
                pending = queueGeometryChange(noteData.token, state);
                if (pending.stablePolls >= RESIZE_STABLE_POLLS &&
                    now - pending.firstSeen >= RESIZE_SETTLE_MS) {
                    changedIndices.push(i);
                }
            } else {
                clearPendingGeometry(noteData.token);
            }
        }

        // Reading getPoints() is comparatively expensive. Audit all curves
        // every 2.7 s, not on every geometry poll.
        if (now - lastManualAuditTime >= MANUAL_AUDIT_INTERVAL_MS) {
            lastManualAuditTime = now;
            for (i = 0; i < watchedGroup.getNumNotes(); i++) {
                note = watchedGroup.getNote(i);
                noteData = note.getScriptData(NOTE_DATA_KEY);
                if (!noteData || !noteData.token ||
                    noteStateChanged(note, noteData.state) ||
                    pendingGeometryChanges[String(noteData.token)]) {
                    continue;
                }
                curve = findCurveByToken(watchedGroup, noteData.token);
                if (!curve) {
                    continue;
                }
                curveData = curve.getScriptData(CURVE_DATA_KEY);
                auditManualCurve(note, noteData, curve, curveData);
            }
        }

        if (newIndices.length > 0 || changedIndices.length > 0) {
            watchedProject.newUndoRecord();
            for (i = 0; i < newIndices.length; i++) {
                try {
                    processNewNote(watchedGroup, newIndices[i]);
                } catch (newError) {
                    errors.push("new note " + newIndices[i] + ": " + String(newError));
                }
            }
            for (i = 0; i < changedIndices.length; i++) {
                try {
                    synchronizeChangedNote(watchedGroup, changedIndices[i]);
                    note = watchedGroup.getNote(changedIndices[i]);
                    noteData = note.getScriptData(NOTE_DATA_KEY);
                    if (noteData && noteData.token) {
                        clearPendingGeometry(noteData.token);
                    }
                } catch (changeError) {
                    errors.push("changed note " + changedIndices[i] + ": " + String(changeError));
                }
            }
        }
        if (errors.length > 0) {
            SV.print("Full Flat Pitch Live watcher warnings: " + errors.join(" | "));
        }
    } catch (scanError) {
        SV.print("Full Flat Pitch Live watcher error: " + String(scanError));
    }

    if (watcherActive) {
        SV.setTimeout(POLL_INTERVAL_MS, scanForNewNotes);
    }
}

function getSettingsFromDialog() {
    var mainForm;
    var mainResult;
    var mainAnswers;
    var vibAnswers = {
        vibratoWaveform: 0,
        vibratoDepth: 12,
        vibratoRate: 5.5,
        vibratoDelay: 25,
        vibratoFadeIn: 120,
        vibratoFadeOut: 180
    };

    // Keep explanatory copy in its own message window so it cannot overlap
    // a slider or label in SynthV's custom-dialog layout.
    SV.showMessageBox(
        "Full Flat Pitch - Pitch modes",
        "NATURAL TRANSITIONS: creates a short glide between adjacent notes. " +
        "The selected duration is shared across normal-length note boundaries. " +
        "Very short notes shorten the glide to prevent overlap.\n\n" +
        "STRICTLY FLAT: removes the transition glide. Notes remain at their " +
        "written pitch unless optional algorithmic vibrato is enabled.\n\n" +
        "Vibrato is completely off by default. The next settings window only " +
        "appears when Algorithmic is selected."
    );

    mainForm = {
        title: "Full Flat Pitch - Live v3.8",
        message: "Choose the pitch behavior and transition duration.",
        buttons: "YesNoCancel",
        widgets: [
            {
                name: "transitionMode",
                type: "ComboBox",
                label: "Pitch behavior",
                choices: ["Natural transitions", "Strictly flat / no glide"],
                default: 0
            },
            {
                name: "transitionSeconds",
                type: "Slider",
                label: "Transition duration",
                format: "%1.2f seconds",
                minValue: 0,
                maxValue: 0.50,
                interval: 0.01,
                default: 0.12
            },
            {
                name: "vibratoMode",
                type: "ComboBox",
                label: "Vibrato",
                choices: ["Completely off", "Algorithmic vibrato"],
                default: 0
            },
            {
                name: "clearExisting",
                type: "CheckBox",
                text: "Remove old pitch curves before setup",
                default: true
            }
        ]
    };

    mainResult = SV.showCustomDialog(mainForm);
    if (!mainResult || mainResult.status !== "Yes") {
        return null;
    }
    mainAnswers = mainResult.answers;

    if (mainAnswers.vibratoMode === 1) {
        SV.showMessageBox(
            "Full Flat Pitch - Vibrato guide",
            "WAVEFORM controls the shape. Depth is the amount of pitch movement. " +
            "Rate is cycles per second. Start After delays vibrato into the note. " +
            "Fade In and Fade Out soften its entrance and ending. " +
            "Sine is smooth; Triangle has a more pronounced shape."
        );

        var vibratoForm = {
            title: "Full Flat Pitch - Vibrato settings",
            message: "Optional algorithmic vibrato controls.",
            buttons: "YesNoCancel",
            widgets: [
                {
                    name: "vibratoWaveform",
                    type: "ComboBox",
                    label: "Waveform",
                    choices: ["Smooth sine", "Soft triangle"],
                    default: 0
                },
                {
                    name: "vibratoDepth",
                    type: "Slider",
                    label: "Depth",
                    format: "%1.0f cents",
                    minValue: 1,
                    maxValue: 60,
                    interval: 1,
                    default: 12
                },
                {
                    name: "vibratoRate",
                    type: "Slider",
                    label: "Rate",
                    format: "%1.1f Hz",
                    minValue: 2,
                    maxValue: 10,
                    interval: 0.1,
                    default: 5.5
                },
                {
                    name: "vibratoDelay",
                    type: "Slider",
                    label: "Start after",
                    format: "%1.0f%% of note",
                    minValue: 0,
                    maxValue: 80,
                    interval: 1,
                    default: 25
                },
                {
                    name: "vibratoFadeIn",
                    type: "Slider",
                    label: "Fade in",
                    format: "%1.0f ms",
                    minValue: 0,
                    maxValue: 800,
                    interval: 10,
                    default: 120
                },
                {
                    name: "vibratoFadeOut",
                    type: "Slider",
                    label: "Fade out",
                    format: "%1.0f ms",
                    minValue: 0,
                    maxValue: 800,
                    interval: 10,
                    default: 180
                }
            ]
        };
        var vibResult = SV.showCustomDialog(vibratoForm);
        if (!vibResult || vibResult.status !== "Yes") {
            return null;
        }
        vibAnswers = vibResult.answers;
    }

    return {
        transitionsEnabled: mainAnswers.transitionMode === 0,
        transitionSeconds: clamp(Number(mainAnswers.transitionSeconds), 0, 0.50),
        vibratoEnabled: mainAnswers.vibratoMode === 1,
        vibratoWaveform: Number(vibAnswers.vibratoWaveform) === 1 ? 1 : 0,
        vibratoDepthCents: clamp(Number(vibAnswers.vibratoDepth), 1, 60),
        vibratoRateHz: clamp(Number(vibAnswers.vibratoRate), 2, 10),
        vibratoDelayPercent: clamp(Number(vibAnswers.vibratoDelay), 0, 80),
        vibratoFadeInMs: clamp(Number(vibAnswers.vibratoFadeIn), 0, 800),
        vibratoFadeOutMs: clamp(Number(vibAnswers.vibratoFadeOut), 0, 800),
        clearExistingPitchControls: mainAnswers.clearExisting === true
    };
}

function main() {
    var currentGroup;
    settings = getSettingsFromDialog();
    if (!settings) {
        SV.finish();
        return;
    }

    currentGroup = getCurrentGroupTarget();
    if (!currentGroup) {
        SV.showMessageBox(
            "Full Flat Pitch - Live v3.8",
            "No active note group was found. Open a note group in the piano roll and run the script again."
        );
        SV.finish();
        return;
    }

    watchedGroup = currentGroup;
    watchedProject = SV.getProject();
    timeAxis = watchedProject ? watchedProject.getTimeAxis() : null;

    if (!watchedProject || !timeAxis) {
        SV.showMessageBox(
            "Full Flat Pitch - Live v3.8",
            "The current project or its time axis could not be accessed."
        );
        SV.finish();
        return;
    }

    initializeGroup();
}
