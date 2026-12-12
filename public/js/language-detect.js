/**
 * Maps a file path to a registered Monaco language id.
 *
 * Monaco does not infer a language from the model URI: `createModel(value,
 * undefined, uri)` always yields the plaintext language. Callers that create a
 * model for a real file pass the language list from
 * `monaco.languages.getLanguages()` here so syntax highlighting, bracket
 * matching, and language services follow the file extension.
 */

/** @param {unknown} value */
function toLowerString(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/**
 * @param {string} filePath Absolute or relative path of the file.
 * @param {Array<{ id?: string, extensions?: string[], filenames?: string[] }>} languages
 *   Registered languages (`monaco.languages.getLanguages()`).
 * @returns {string | undefined} The matching language id, or undefined when nothing matches.
 */
export function detectLanguageFromPath(filePath, languages) {
  if (!filePath || !Array.isArray(languages)) return undefined;
  const normalized = String(filePath).replace(/\\/g, '/');
  const baseName = toLowerString(normalized.split('/').pop());
  if (!baseName) return undefined;

  // Exact filename wins first: "Dockerfile", "Makefile", "CMakeLists.txt".
  for (const language of languages) {
    if (!language || typeof language.id !== 'string' || !Array.isArray(language.filenames)) continue;
    if (language.filenames.some((name) => toLowerString(name) === baseName)) {
      return language.id;
    }
  }

  const dotIndex = baseName.lastIndexOf('.');
  if (dotIndex <= 0) return undefined;
  const extension = baseName.slice(dotIndex);

  for (const language of languages) {
    if (!language || typeof language.id !== 'string' || !Array.isArray(language.extensions)) continue;
    if (language.extensions.some((ext) => toLowerString(ext) === extension)) {
      return language.id;
    }
  }
  return undefined;
}
