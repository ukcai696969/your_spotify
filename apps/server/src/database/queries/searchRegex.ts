// Diacritic-insensitive search pattern (upstream #551): searching "beyonce"
// should find "Beyoncé", and searching "beyoncé" should find "Beyonce".
// No schema change / no normalised shadow field: each letter in the query is
// expanded to a character class of itself plus its accented variants, and the
// existing case-insensitive flag is kept. Regex metacharacters in the user
// input are escaped, so a query like "a.c" or "(" matches literally instead
// of acting as a pattern (or throwing).

const VARIANTS: Record<string, string> = {
  a: "aàáâãäåāăąǎȁȃạảấầẩẫậắằẳẵặæǽ",
  c: "cçćĉċč",
  d: "dďđð",
  e: "eèéêëēĕėęěȅȇẹẻẽếềểễệ",
  g: "gĝğġģ",
  h: "hĥħ",
  i: "iìíîïĩīĭįıǐȉȋịỉ",
  j: "jĵ",
  k: "kķ",
  l: "lĺļľŀł",
  n: "nñńņňŉ",
  o: "oòóôõöøōŏőǒȍȏọỏốồổỗộớờởỡợœ",
  r: "rŕŗřȑȓ",
  s: "sśŝşšșß",
  t: "tţťŧțþ",
  u: "uùúûüũūŭůűųǔȕȗụủứừửữự",
  y: "yýÿŷỳỵỷỹ",
  z: "zźżž",
};

// Reverse lookup so typing an accented/special letter itself ("æ", "ø", "ß")
// expands to the same class as typing its base letter.
const VARIANTS_BY_CHAR: Record<string, string> = {};
for (const [base, variants] of Object.entries(VARIANTS)) {
  VARIANTS_BY_CHAR[base] = variants;
  for (const variant of variants) {
    VARIANTS_BY_CHAR[variant] = variants;
  }
}

const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/g;

function escapeRegExpChar(char: string): string {
  return char.replace(REGEX_METACHARACTERS, "\\$&");
}

/** Base letter of a character with its diacritics stripped, lowercased. */
function baseLetter(char: string): string {
  return char
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function diacriticInsensitiveRegex(str: string): RegExp {
  // NFC first so a decomposed query ("e" + combining acute) is one character.
  const pattern = [...str.normalize("NFC")]
    .map((char) => {
      // A stray combining mark (nothing to compose with) matches nothing
      // extra; stored names may carry it after the preceding letter, which
      // the optional combining-mark suffix below already absorbs.
      if (/[\u0300-\u036f]/.test(char)) return "";
      const variants = VARIANTS_BY_CHAR[baseLetter(char)];
      if (variants) {
        // Optional combining marks so a stored decomposed name ("e" +
        // U+0301) also matches. Embed the literal U+0300/U+036F characters
        // in the pattern rather than \u escapes: MongoDB's PCRE2 engine may
        // reject \u, while a literal range is valid in both JS and PCRE2.
        return `[${variants}][${"\u0300"}-${"\u036f"}]*`;
      }
      return escapeRegExpChar(char);
    })
    .join("");
  // A query of only combining marks (or empty) builds an empty pattern,
  // which would match everything; match nothing instead.
  if (!pattern) return new RegExp("$^", "i");
  return new RegExp(pattern, "i");
}
