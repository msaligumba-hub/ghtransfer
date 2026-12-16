'use strict';
// File type rules: Google formats, Office formats and file names OneDrive won't take.

const G = 'application/vnd.google-apps.';
const MIME = {
  folder: G + 'folder',
  gdoc: G + 'document',
  gsheet: G + 'spreadsheet',
  gslides: G + 'presentation',
  gdraw: G + 'drawing',
  shortcut: G + 'shortcut',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
};

// Google-only formats and what they are saved as outside Google.
const GOOGLE_EXPORT = {
  [MIME.gdoc]: { mime: MIME.docx, ext: '.docx', label: 'Word' },
  [MIME.gsheet]: { mime: MIME.xlsx, ext: '.xlsx', label: 'Excel' },
  [MIME.gslides]: { mime: MIME.pptx, ext: '.pptx', label: 'PowerPoint' },
  [MIME.gdraw]: { mime: MIME.pdf, ext: '.pdf', label: 'PDF' },
};

const GOOGLE_CANNOT_COPY = {
  [G + 'form']: 'Google Forms can’t be downloaded, so they can’t be copied',
  [G + 'site']: 'Google Sites can’t be copied as files',
  [G + 'map']: 'Google My Maps can’t be copied as files',
  [G + 'jam']: 'Jamboards can’t be copied as files',
  [G + 'script']: 'Apps Script projects can’t be copied as files',
  [G + 'fusiontable']: 'Fusion Tables can’t be copied',
  [MIME.shortcut]: 'This is a shortcut, not a file',
};

// Office files that Google can turn into Docs, Sheets or Slides.
const OFFICE_TO_GOOGLE = [
  { exts: ['.docx', '.doc', '.rtf', '.odt'], to: MIME.gdoc },
  { exts: ['.xlsx', '.xls', '.ods', '.csv'], to: MIME.gsheet },
  { exts: ['.pptx', '.ppt', '.odp'], to: MIME.gslides },
];

function isGoogleNative(mime) { return typeof mime === 'string' && mime.startsWith(G) && mime !== MIME.folder; }

function splitExt(name) {
  const i = name.lastIndexOf('.');
  if (i <= 0 || i === name.length - 1 || name.length - i > 6) return [name, ''];
  return [name.slice(0, i), name.slice(i)];
}

function officeTarget(name) {
  const ext = splitExt(name)[1].toLowerCase();
  const hit = OFFICE_TO_GOOGLE.find((r) => r.exts.includes(ext));
  return hit ? hit.to : null;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|\.lock|desktop\.ini)$/i;

// OneDrive rejects some characters and names. Returns a safe name.
function oneDriveName(name) {
  let n = String(name).replace(/["*:<>?/\\|]/g, '_').replace(/[\u0000-\u001f]/g, '');
  n = n.replace(/^\s+/, '').replace(/[\s.]+$/, '');
  if (n.startsWith('~$')) n = '_' + n.slice(1);
  if (/_vti_/i.test(n)) n = n.replace(/_vti_/ig, '_vti-');
  const [base, ext] = splitExt(n);
  if (RESERVED.test(n) || RESERVED.test(base)) n = base + '_' + ext;
  if (!n) n = 'Untitled';
  if (n.length > 250) { const [b, e] = splitExt(n); n = b.slice(0, 250 - e.length) + e; }
  return n;
}

function numbered(name, n) {
  const [b, e] = splitExt(name);
  return `${b} (${n})${e}`;
}

module.exports = {
  MIME, GOOGLE_EXPORT, GOOGLE_CANNOT_COPY, isGoogleNative, splitExt, officeTarget, oneDriveName, numbered,
};
