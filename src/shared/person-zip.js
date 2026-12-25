// A consumer zip made for one named person (#37/17): the small rules shared by the builder and its test.

/** File name: the person's name when given, so two zips in one Downloads folder are not mixed up. */
export function zipFileName(person, fallback) {
  const p = String(person || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `bae-${p || fallback}.zip`;
}

/** Only verified GitHub accounts can be trusted from a zip (the same rule the receiving install applies). */
export function cleanDevelopers(list) {
  return [...new Set((Array.isArray(list) ? list : []).filter((d) => /^gh:[A-Za-z0-9-]{1,39}$/.test(d)))];
}

/** What the recipient does, in order: the steps that worked on real installs. Someone who only views data needs no user scripts. */
export function installSteps(fileName, { collect = true } = {}) {
  return [
    `Extract ${fileName} into a folder you will keep (for example Documents/Bae). Chrome runs it from there: don't delete or move it.`,
    'In Chrome open chrome://extensions and switch on "Developer mode" (top right).',
    'Press "Load unpacked" and choose the extracted folder (the one with manifest.json in it).',
    ...(collect ? ['On the Bae card press "Details" and switch on "Allow User Scripts".'] : []),
    'Bae opens by itself, fetches its apps and shows how far it is: usually 2 to 5 minutes. The computer that made this file has to be on, with Chrome open.' + (collect ? ' When it is done, sign in to the sites it collects from.' : ''),
  ];
}
