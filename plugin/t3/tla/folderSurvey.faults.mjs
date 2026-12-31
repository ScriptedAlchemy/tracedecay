const fault = (name, find, replace, breaks) => ({ name, file: '../src/core/folderSurvey.ts', find, replace, breaks });
export default [
  fault('a search is answered from the listing', 'request.branches || request.search ||', 'request.branches ||', 'gitModesAreRefused'),
  fault("a repository's entrance is mapped as a folder",
    " || listing.repositories.some(row => row.path === directory)", '', 'anEntranceIsNoDirectory'),
  fault('a sibling with the same first letters counts as inside',
    "path.startsWith(directory + '/')", 'path.startsWith(directory)', 'everyEntryStaysInTheDirectory'),
  fault("a repository's file is counted in the folder around it", '    if (held?.repository) continue;\n', '', 'theCensusCountsListedFiles'),
  fault('a census undercounts its entries', 'count: files.length, total: ordered.length,',
    'count: files.length, total: ordered.length - 1,', 'aPageFitsItsTotal'),
];
