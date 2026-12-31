const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, readsInPlace } = require('../support.cjs');

test('clojure_sibling_declarations_own_their_calls', async () => {
  const file = await extract('example.clj', '(defn hello [] 1)\n(defn greet "Greeting" [] (hello))\n');
  assert.deepEqual(file.callsByOwner(), [['function', 'greet', 1, ['hello']]]);
});

test('closing_a_nested_namespace_restores_the_enclosing_path', async () => {
  const file = await extract('x.clj', '(ns a (ns b (defn f [] 1)) (defn g [] 2))\n(defn h [] 3)\n');
  assert.deepEqual(file.nodes.map(node => node.qualifiedName), [
    'x.clj', 'x.clj::a', 'x.clj::b', 'x.clj::a::b::f', 'x.clj::a::g', 'x.clj::h',
  ]);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.clj', '(defn tiny [] 1)\n', line =>
    ['function', 'region.clj::tiny', 'tiny', 'public', `${line}:0-${line}:16`, '(defn tiny [] 1)']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.clj', `(ns kit.box "Boxes."
  (require '[kit.pile :as pile])
  (defn inside [] (go)))
(import 'java.util.Date)
(use 'kit.more)

(def limit (bound 3))
(defonce state 1)
(defprotocol Shape (area [this]))
(defrecord Box [side] Shape (area [this] (grow side)))
(deftype Pile [side])
(definterface Thing (go []))

(defn grow "Grows." [x by]
  (let [y (scale x)]
    (defn local [] (inner))
    [y #(shrink %)]))

(defn- hidden [x] x)
(defn ^:private hidden [x] (use x))
(defmacro twice [x] (list x))
(when true (defn nested [] (go)))
(defmulti kind :type)
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.clj', 'kit/kit.clj', 'public', '0:0-22:0', null],
      ['module', 'kit/kit.clj::kit.box', 'kit.box', 'public', '0:0-2:24', null],
      // A use is named by its target, and all three kinds stand for the file, even inside `ns`.
      ['use', 'kit/kit.clj::require', 'kit.pile', 'private', '1:2-1:32', "(require '[kit.pile :as pile])"],
      ['function', 'kit/kit.clj::kit.box::inside', 'inside', 'public', '2:2-2:23', '(defn inside [] (go))'],
      ['use', 'kit/kit.clj::require', 'java.util.Date', 'private', '3:0-3:24', "(import 'java.util.Date)"],
      ['use', 'kit/kit.clj::require', 'kit.more', 'private', '4:0-4:15', "(use 'kit.more)"],
      ['const', 'kit/kit.clj::limit', 'limit', 'public', '6:0-6:21', '(def limit (bound 3))'],
      ['const', 'kit/kit.clj::state', 'state', 'public', '7:0-7:17', '(defonce state 1)'],
      ['class', 'kit/kit.clj::Shape', 'Shape', 'public', '8:0-8:33', '(defprotocol Shape (area [this]))'],
      ['class', 'kit/kit.clj::Box', 'Box', 'public', '9:0-9:54', '(defrecord Box [side] Shape (area [this] (grow side)))'],
      ['class', 'kit/kit.clj::Pile', 'Pile', 'public', '10:0-10:21', '(deftype Pile [side])'],
      ['class', 'kit/kit.clj::Thing', 'Thing', 'public', '11:0-11:28', '(definterface Thing (go []))'],
      ['function', 'kit/kit.clj::grow', 'grow', 'public', '13:0-16:21', '(defn grow "Grows." [x by]'],
      ['function', 'kit/kit.clj::hidden', 'hidden', 'private', '18:0-18:20', '(defn- hidden [x] x)'],
      // Metadata stays out of the name.
      ['function', 'kit/kit.clj::hidden', 'hidden', 'private', '19:0-19:35',
        '(defn ^:private hidden [x] (use x))'],
      ['macro', 'kit/kit.clj::twice', 'twice', 'public', '20:0-20:29', '(defmacro twice [x] (list x))'],
      ['function', 'kit/kit.clj::nested', 'nested', 'public', '21:11-21:32', '(defn nested [] (go))'],
    ],
    edges: [
      ['contains', 'kit/kit.clj', 'kit/kit.clj::kit.box', 0],
      ['contains', 'kit/kit.clj::kit.box', 'kit/kit.clj::require@1:2', 1],
      ['contains', 'kit/kit.clj::kit.box', 'kit/kit.clj::kit.box::inside', 2],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::require@3:0', 3],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::require@4:0', 4],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::limit', 6],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::state', 7],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::Shape', 8],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::Box', 9],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::Pile', 10],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::Thing', 11],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::grow', 13],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::hidden@18:0', 18],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::hidden@19:0', 19],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::twice', 20],
      ['contains', 'kit/kit.clj', 'kit/kit.clj::nested', 21],
    ],
    references: [
      ['calls', 'kit/kit.clj::kit.box::inside', 'go', '2:18'],
      // Every list head is a call, also a special form. Local definitions are not, and `#()` hides its call.
      ['calls', 'kit/kit.clj::grow', 'let', '14:2'],
      ['calls', 'kit/kit.clj::grow', 'scale', '14:10'],
      ['calls', 'kit/kit.clj::grow', 'inner', '15:19'],
      ['calls', 'kit/kit.clj::hidden@19:0', 'use', '19:27'],
      ['calls', 'kit/kit.clj::twice', 'list', '20:20'],
      ['calls', 'kit/kit.clj::nested', 'go', '21:27'],
    ],
  });
});

test('a computed head is not a call of its argument, and metadata gives no calls', async () => {
  const file = await extract('a.clj', '(defn ^{:tag (g)} f [x] ((factory) x))\n');
  assert.deepEqual(file.callsByOwner(), [['function', 'f', 0, ['factory']]]);
});

test('each import target has its own use', async () => {
  const file = await extract('a.clj', "(require 'a.b '[c.d :as d])\n(import '(java.util Date List) java.io.File)\n");
  assert.deepEqual(file.nodes.slice(1).map(node => node.name),
    ['a.b', 'c.d', 'java.util.List', 'java.util.Date', 'java.io.File']);
});
