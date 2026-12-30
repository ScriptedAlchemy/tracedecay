const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, padded } = require('../support.cjs');

test('ddl_declarations_keep_the_local_name_and_qualified_signature', async () => {
  const file = await extract('migration.sql', 'CREATE TABLE app.users (id INT);\nDROP TABLE app.users;\n');
  assert.deepEqual(file.all('class').map(node => [node.name, node.startLine, node.signature]), [
    ['users', 0, 'CREATE TABLE app.users (id INT)'],
    ['users', 1, 'DROP TABLE app.users'],
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'CREATE TABLE tiny (id INT);\n');
  const file = await extract('region.sql', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.sql', 'region.sql', 'public', `0:0-${lines}:0`, null],
      ['class', 'region.sql::tiny', 'tiny', 'public', `${lines}:0-${lines}:26`, 'CREATE TABLE tiny (id INT)'],
    ],
    edges: [['contains', 'region.sql', 'region.sql::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every statement has these rows and no others', async () => {
  const file = await extract('kit/box.sql', `-- The kit.
CREATE TABLE kit.box (
  id INT
);
ALTER TABLE kit.box ADD COLUMN lid INT;
CREATE VIEW "big box" AS SELECT * FROM kit.box;
CREATE MATERIALIZED VIEW shelf AS SELECT 1;
CREATE FUNCTION kit.grow(n INT) RETURNS INT AS $$ SELECT n + 1; $$ LANGUAGE sql;
CREATE PROCEDURE shut() LANGUAGE sql AS $$ SELECT 1 $$;
CREATE INDEX box_id ON kit.box (id);
CREATE TRIGGER ring AFTER INSERT ON kit.box FOR EACH ROW EXECUTE FUNCTION kit.grow();
CREATE SCHEMA kit;
CREATE TYPE side AS ENUM ('left', 'right');
SELECT * FROM kit.box;
ALTER VIEW shelf RENAME TO rack; DROP VIEW rack;
DROP FUNCTION kit.grow;
DROP PROCEDURE shut;
DROP TABLE IF EXISTS kit.box;
`);
  const path = 'kit/box.sql';
  assert.deepEqual(file.everything(), {
    // A statement that changes or drops an object is a node like the one that creates it. An
    // index, a trigger, a schema and a type have none.
    nodes: [
      ['file', path, path, 'public', '0:0-17:0', null],
      ['class', `${path}::box`, 'box', 'public', '1:0-3:1', 'CREATE TABLE kit.box ('],
      ['class', `${path}::box`, 'box', 'public', '4:0-4:38', 'ALTER TABLE kit.box ADD COLUMN lid INT'],
      // A quoted name keeps its quotes.
      ['class', `${path}::"big box"`, '"big box"', 'public', '5:0-5:46', 'CREATE VIEW "big box" AS SELECT * FROM kit.box'],
      ['class', `${path}::shelf`, 'shelf', 'public', '6:0-6:42', 'CREATE MATERIALIZED VIEW shelf AS SELECT 1'],
      ['function', `${path}::grow`, 'grow', 'public', '7:0-7:79',
        'CREATE FUNCTION kit.grow(n INT) RETURNS INT AS $$ SELECT n + 1; $$ LANGUAGE sql'],
      ['function', `${path}::shut`, 'shut', 'public', '8:0-8:54', 'CREATE PROCEDURE shut() LANGUAGE sql AS $$ SELECT 1 $$'],
      ['class', `${path}::shelf`, 'shelf', 'public', '14:0-14:31', 'ALTER VIEW shelf RENAME TO rack'],
      ['class', `${path}::rack`, 'rack', 'public', '14:33-14:47', 'DROP VIEW rack'],
      ['function', `${path}::grow`, 'grow', 'public', '15:0-15:22', 'DROP FUNCTION kit.grow'],
      ['function', `${path}::shut`, 'shut', 'public', '16:0-16:19', 'DROP PROCEDURE shut'],
      ['class', `${path}::box`, 'box', 'public', '17:0-17:28', 'DROP TABLE IF EXISTS kit.box'],
    ],
    edges: [
      ['contains', path, `${path}::box@1:0`, 1],
      ['contains', path, `${path}::box@4:0`, 4],
      ['contains', path, `${path}::"big box"`, 5],
      ['contains', path, `${path}::shelf@6:0`, 6],
      ['contains', path, `${path}::grow@7:0`, 7],
      ['contains', path, `${path}::shut@8:0`, 8],
      // Edges of one line are in the order of their IDs.
      ['contains', path, `${path}::rack`, 14],
      ['contains', path, `${path}::shelf@14:0`, 14],
      ['contains', path, `${path}::grow@15:0`, 15],
      ['contains', path, `${path}::shut@16:0`, 16],
      ['contains', path, `${path}::box@17:0`, 17],
    ],
  });
});

test('a file with an error keeps the statements around it', async () => {
  const file = await extract('kit.sql', 'CREATE TABLE box (id INT);\nCREAT TABLE lid (id INT);\nDROP TABLE pin;\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.sql', 'kit.sql', 'public', '0:0-2:0', null],
      ['class', 'kit.sql::box', 'box', 'public', '0:0-0:25', 'CREATE TABLE box (id INT)'],
      ['class', 'kit.sql::pin', 'pin', 'public', '2:0-2:14', 'DROP TABLE pin'],
    ],
    edges: [['contains', 'kit.sql', 'kit.sql::box', 0], ['contains', 'kit.sql', 'kit.sql::pin', 2]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 2:1'],
  });
});

test('a statement inside an error has no node', async () => {
  // The grammar wants a semicolon after BEGIN.
  const file = await extract('kit.sql', 'BEGIN DROP TABLE box');
  assert.deepEqual(file.everything(), {
    nodes: [['file', 'kit.sql', 'kit.sql', 'public', '0:0-0:0', null]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 1:1'],
  });
});
