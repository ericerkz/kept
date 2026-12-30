// Match the server attachment policy, including document providers that only
// return application/octet-stream for a supported filename.
const TYPES: Record<string,string> = {
  pdf:'application/pdf',doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt:'text/plain',csv:'text/csv',md:'text/markdown',json:'application/json',xml:'application/xml',
  zip:'application/zip',rar:'application/vnd.rar','7z':'application/x-7z-compressed',gz:'application/gzip',tar:'application/x-tar',
  odt:'application/vnd.oasis.opendocument.text',ods:'application/vnd.oasis.opendocument.spreadsheet',odp:'application/vnd.oasis.opendocument.presentation',
  m4a:'audio/mp4',mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg',aac:'audio/aac',flac:'audio/flac',
  // Images and attachments of encrypted notes (see utils/note-crypto.ts).
  keptenc:'application/octet-stream'
};
const ALIASES: Record<string,string> = {'application/x-zip-compressed':'application/zip','multipart/x-zip':'application/zip','application/x-rar-compressed':'application/vnd.rar','application/x-gzip':'application/gzip',
  'audio/x-m4a':'audio/mp4','audio/m4a':'audio/mp4','audio/mp3':'audio/mpeg','audio/x-wav':'audio/wav','audio/wave':'audio/wav','audio/vnd.wave':'audio/wav',
  // Firefox and Windows name these by their container or by an older name.
  'video/ogg':'audio/ogg','application/ogg':'audio/ogg','audio/x-aac':'audio/aac','audio/vnd.dlna.adts':'audio/aac','audio/x-flac':'audio/flac'};
export function attachmentMimeType(filename: string, type = '') {
  const extension = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  const expected = TYPES[extension];
  const supplied = ALIASES[type.toLowerCase()] || type.toLowerCase();
  if (!expected || (supplied && supplied !== 'application/octet-stream' && supplied !== 'text/plain' && supplied !== expected)) throw new Error('Choose a supported document, text file, audio file or archive.');
  return supplied === 'text/plain' ? supplied : expected;
}

// Attachments a browser can show (#184): PDFs, and text formats shown as plain
// text. Never XML or HTML as markup: the file would run with Kept's access.
const VIEWABLE: Record<string,string> = {
  pdf:'application/pdf',
  txt:'text/plain;charset=utf-8',csv:'text/plain;charset=utf-8',md:'text/plain;charset=utf-8',
  json:'text/plain;charset=utf-8',xml:'text/plain;charset=utf-8'
};
export function viewableAttachmentType(filename = '') {
  const extension = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  return VIEWABLE[extension] || '';
}

// Audio attachments play in the app (#236). Returns the type to play the file
// as, or '' for anything else. It comes from the extension, as the stored bytes
// are served without a type.
export function audioAttachmentType(filename = '') {
  const extension = filename.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
  const type = Object.hasOwn(TYPES, extension) ? TYPES[extension] : '';
  return type.startsWith('audio/') ? type : '';
}

// A recording made in Kept carries its start time and length in its file name,
// so the length shows without downloading it: on cards, offline, in encrypted
// notes and after an export. ASCII only, as the name travels in upload headers.
export function voiceNoteFilename(startedAt: Date, durationMs: number) {
  const two = (value: number) => String(value).padStart(2, '0');
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  const day = `${startedAt.getFullYear()}-${two(startedAt.getMonth() + 1)}-${two(startedAt.getDate())}`;
  const time = `${two(startedAt.getHours())}.${two(startedAt.getMinutes())}.${two(startedAt.getSeconds())}`;
  return `Voice note ${day} ${time} (${Math.floor(seconds / 60)}m${two(seconds % 60)}s).m4a`;
}

// The length of a recording made in Kept, in seconds, or 0 if it isn't one.
export function voiceNoteSeconds(filename = '') {
  const match = filename.match(/^Voice note \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d \((\d+)m(\d\d)s\)\.m4a$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

export function playbackTime(seconds: number) {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, String(whole % 60).padStart(2, '0')];
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

// How long an upload may take before it counts as a lost connection: the usual
// 12 seconds, plus time for the file itself at a slow 64 KB a second. With a
// flat limit, a long recording could never upload over a slow connection.
export function uploadTimeoutMs(bytes: number) {
  return 12000 + Math.ceil(bytes / 64);
}
