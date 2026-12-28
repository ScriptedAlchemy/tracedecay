/** T3 searches the checkout for names first, so its answers also say what that search leaves out. */
export const withHostSearchNote = <Coverage extends { limitations?: readonly string[] }>(coverage: Coverage) => ({
  ...coverage,
  limitations: coverage.limitations?.map(note =>
    note.replace(/^Not searched: (?=all files that Git ignores\.$)/, '$&binary files and UTF-16 text; folders that T3 excludes; ')),
});
