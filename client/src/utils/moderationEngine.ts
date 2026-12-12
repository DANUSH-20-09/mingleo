// Client-side quick safety validation engine

const TOXIC_PATTERNS = [
  // Telugu (Transliterated & Script)
  'lanja', 'denga', 'dengu', 'dengutha', 'puku', 'pooku', 'gudda', 'boku', 'modda', 'munda',
  'kutha', 'lafoot', 'veshya', 'చావురా', 'లంజ', 'దెంగ', 'పూకు', 'గుద్ద', 'మొడ్డ', 'ముండ',
  // Hindi
  'madarchod', 'behenchod', 'chutiya', 'bhosdike', 'randi', 'gaand', 'gandu', 'lund', 'harami',
  'मादरचोद', 'बहनचोद', 'चूतिया', 'भोसडीके', 'रंडी',
  // Tamil
  'thevidiya', 'ootha', 'poolu', 'koothi', 'punda', 'thayoli', 'baadu', 'தேவிடியா', 'பூலு',
  // English
  'fuck', 'bitch', 'cunt', 'dick', 'pussy', 'nigger', 'faggot', 'kill yourself', 'kys', 'send nudes', 'show tits'
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collapseSpacedLetters(text: string): string {
  return text.replace(/(^|[^\p{L}\p{N}])((?:\p{L}\s+){2,}\p{L})(?=[^\p{L}\p{N}]|$)/gu, (_m, prefix, seq) => {
    return prefix + seq.replace(/\s+/g, '');
  });
}

const COMPILED_PATTERNS = TOXIC_PATTERNS.map((word) => ({
  word,
  regex: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(word.toLowerCase())}([^\\p{L}\\p{N}]|$)`, 'iu'),
}));

export function quickClientModeration(text: string): { isClean: boolean; flaggedWord?: string } {
  if (!text) return { isClean: true };
  const lower = text
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/[3]/g, 'e')
    .replace(/[1!]/g, 'i')
    .replace(/[0]/g, 'o');
  const despaced = collapseSpacedLetters(lower);

  for (const { word, regex } of COMPILED_PATTERNS) {
    if (regex.test(lower) || regex.test(despaced)) {
      return { isClean: false, flaggedWord: word };
    }
  }

  return { isClean: true };
}
