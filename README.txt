FULL FLAT PITCH - LIVE v3.8
Provider / author: ALilBitOfMusic
Target: Synthesizer V Studio 2 Pro (2.3.1 target)

WHAT CHANGED IN v3.8
- Re-anchors each managed pitch curve to the exact note onset and written
  pitch whenever the curve is checked after editing.
- Converts existing points through absolute time and absolute pitch before
  re-anchoring. This preserves the drawn contour while removing accidental
  anchor displacement relative to the note's center line.
- Keeps note-relative point coordinates consistent after note movement,
  resizing, or pitch changes.
- Uses new v3.8 script-data keys so metadata from earlier versions is not
  mistaken for current curve metadata.

INSTALLATION
1. Make a backup copy of your SynthV project.
2. Put Full_Flat_Pitch_Live_v3_8.js in the SynthV scripts folder.
3. Restart SynthV or refresh the script list.
4. Open the note group you want to process and run the script.

IMPORTANT
- If the startup option to clear existing pitch controls is enabled, all
  pitch-control objects in the selected group are removed during setup.
- The live watcher monitors the group active when the script is launched.
- Re-anchoring preserves the absolute contour; it does not force every manual
  pitch point to zero offset. That would erase intentional manual tuning.
- The watcher repairs/re-anchors after it detects an edit. It cannot guarantee
  that SynthV never briefly displays its generated pitch while the user is
  actively dragging a curve.

TESTING
This file has passed a JavaScript syntax check. It has not been executed in
Synthesizer V Studio 2.3.1. Test on a duplicate project first, including:
- a flat curve, to confirm its center aligns with the note's written pitch;
- a manually tuned curve, to confirm the audible contour is preserved;
- moving the curve anchor, to confirm it is re-anchored to the note;
- resizing and transposing a note.
