'use strict';

// White, and the light and dark theme backgrounds, aren't in the palette any
// more. Notes that saved one look like Default in one theme but keep that
// colour in the other, so they are treated as Default instead (#235).
const LEGACY_DEFAULT_COLOURS = new Set([
  '#ffffff', '#fff', 'white', 'rgb(255,255,255)', 'rgba(255,255,255,1)',
  '#f8f9fa', 'rgb(248,249,250)', 'rgba(248,249,250,1)',
  '#202124', 'rgb(32,33,36)', 'rgba(32,33,36,1)'
]);

function isLegacyDefaultColour(value) {
  return typeof value === 'string' && LEGACY_DEFAULT_COLOURS.has(value.toLowerCase().replace(/\s+/g, ''));
}

function noteColour(value) {
  return isLegacyDefaultColour(value) ? '' : value;
}

// Turns saved legacy colours back into Default once, and tells every device
// that has one of those notes. Leaves updatedAt alone so notes keep their place.
async function clearLegacyDefaultColours({ all, run, getAppSetting, setAppSetting, serverLwwStamp, recordNoteSyncChange }) {
  if (await getAppSetting('legacyDefaultColoursCleared', '')) return 0;
  const rows = (await all("SELECT id, bgColor FROM notes WHERE bgColor IS NOT NULL AND bgColor <> ''"))
    .filter(row => isLegacyDefaultColour(row.bgColor));
  for (const row of rows) {
    const lww = serverLwwStamp();
    await run(`UPDATE notes SET bgColor = '', lwwPhysicalMs = ?, lwwLogical = ?, lwwDeviceId = ?, lwwOperationId = ? WHERE id = ?`,
      [lww.physicalMs, lww.logical, lww.deviceId, lww.operationId, row.id]);
    await recordNoteSyncChange(row.id, 'upsert');
  }
  const users = (await all("SELECT id, defaultNoteColor FROM users WHERE defaultNoteColor <> ''"))
    .filter(user => isLegacyDefaultColour(user.defaultNoteColor));
  for (const user of users) await run("UPDATE users SET defaultNoteColor = '' WHERE id = ?", [user.id]);
  await setAppSetting('legacyDefaultColoursCleared', new Date().toISOString());
  return rows.length;
}

module.exports = { isLegacyDefaultColour, noteColour, clearLegacyDefaultColours };
