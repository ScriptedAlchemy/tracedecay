const fault = (name, find, replace, breaks) => ({ name, file: '../src/core/graphCoverage.ts', find, replace, breaks });
export default [
  // The defect found in beta.162: every unrequested checkout file counted as left out.
  fault('files outside the request count as omitted', '(sample.unread ?? sample.omitted) > 0', 'sample.omitted > 0',
    'truncatedOnlyWhenTheRequestIsIncomplete'),
  fault('a folder matches by prefix', "name.startsWith(path + '/')", 'name.startsWith(path)', 'truncatedOnlyWhenTheRequestIsIncomplete'),
  fault('unread files are counted after they are read', '!sampled.has(name)', 'sampled.has(name)',
    'truncatedOnlyWhenTheRequestIsIncomplete'),
  fault('a graph cut to fit is reported complete', ' || shown.nodes < shown.allNodes', '',
    'truncatedOnlyWhenTheRequestIsIncomplete'),
];
