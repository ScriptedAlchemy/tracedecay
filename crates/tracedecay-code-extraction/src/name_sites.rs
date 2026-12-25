//! Every place where some names stand in a file, and how they stand there.
//!
//! An answer that lists all uses of a declaration has to account for each of
//! these. What this module cannot classify is a [`NameRole::Value`], which needs
//! a relation to explain it. So a form it does not know makes an answer say
//! less, never more.

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::ops::Range;

use tree_sitter::{Node, Tree};

use crate::{LanguageRegistry, ts_provider, typescript_extractor::TypeScriptExtractor};

/// How a name stands in the source.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NameRole {
    /// It names a declaration. `default` when that is the default export, and
    /// `top` when it stands in the file itself and not in another declaration.
    Declaration { default: bool, top: bool },
    /// A parameter, a local variable, or a use of one.
    Local,
    /// It stands behind a dot, or is the key of a member. `root` is the name
    /// before the dot when there is just one.
    Member { root: Option<String> },
    /// Only a type is meant.
    Type,
    /// A module on the way to something else in an import.
    Path,
    /// An import or a re-export that keeps the name.
    Import,
    /// `export { name }` of the file's own declaration.
    Export,
    /// It leaves the file under another name.
    Renamed,
    /// The closing tag of an element.
    Closing,
    /// A call, a read, or anything else.
    Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NameSite {
    pub name: String,
    /// The name that this one was imported as here.
    pub original: Option<String>,
    pub span: Range<usize>,
    pub line: u32,
    pub role: NameRole,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct NameSites {
    pub sites: Vec<NameSite>,
    /// The file takes in names that it does not spell, as `import *` does.
    pub open_import: bool,
    /// Where an import statement spells the path of its module, in TypeScript.
    pub modules: Vec<Range<usize>>,
    /// The parser did not understand all of the file.
    pub broken: bool,
}

/// The language of a file, the text that its parser reads, and the tree.
fn parse<'r, 's>(
    parsers: &'r LanguageRegistry,
    path: &str,
    source: &'s str,
) -> Option<(&'r str, Cow<'s, str>, Tree)> {
    let parser = parsers.extractor_for_file(path)?;
    // Markup and data are read by their words alone.
    if parser.indexes_configuration()
        || matches!(parser.language_name(), "Svelte" | "Astro" | "Markdown")
    {
        return None;
    }
    let parsed = parser.prepare_parse_source(source);
    let tree = match parser.language_name() {
        "TypeScript" => {
            TypeScriptExtractor::parse_source(&parsed, path.rsplit('.').next().unwrap_or("ts"))
        }
        language => ts_provider::parse_extractor_source(
            &parser.retained_grammar_key(path),
            language,
            &parsed,
        ),
    }
    .ok()?;
    Some((parser.language_name(), parsed, tree))
}

/// The sites of `names` in one file, or `None` when no parser reads it.
pub fn name_sites(
    parsers: &LanguageRegistry,
    path: &str,
    source: &str,
    names: &BTreeSet<&str>,
) -> Option<NameSites> {
    let (_, parsed, tree) = parse(parsers, path, source)?;
    let mut found = Finder {
        source: &parsed,
        names: names
            .iter()
            .map(|name| ((*name).to_owned(), None))
            .collect(),
        ..Finder::default()
    };
    found.read(&tree);
    // `import { name as other }` makes `other` mean the same in this file.
    let aliases = std::mem::take(&mut found.aliases);
    if !aliases.is_empty() {
        found.names = aliases
            .into_iter()
            .filter(|(alias, _)| !names.contains(alias.as_str()))
            .map(|(alias, original)| (alias, Some(original)))
            .collect();
        found.read(&tree);
    }
    Some(NameSites {
        sites: found.sites,
        open_import: found.open_import,
        modules: found.modules,
        broken: tree.root_node().has_error(),
    })
}

#[derive(Default)]
struct Finder<'s> {
    source: &'s str,
    /// Each name to look for, with the name it was imported as.
    names: HashMap<String, Option<String>>,
    aliases: Vec<(String, String)>,
    sites: Vec<NameSite>,
    open_import: bool,
    modules: Vec<Range<usize>>,
}

/// Declarations whose name field introduces the name.
fn declares(kind: &str) -> bool {
    [
        "declaration",
        "definition",
        "_item",
        "declarator",
        "signature",
        "variant",
    ]
    .iter()
    .any(|part| kind.contains(part))
        || matches!(
            kind,
            "class" | "function" | "function_expression" | "type_parameter" | "mod_item"
        )
}

fn is_function(kind: &str) -> bool {
    matches!(
        kind,
        "arrow_function" | "closure_expression" | "function_type" | "constructor_type"
    ) || kind.contains("function")
        || kind.contains("method")
        || kind.ends_with("_signature")
}

/// What a name declared in it does not leave on its own.
fn holds_declarations(kind: &str) -> bool {
    is_function(kind)
        || is_block(kind)
        || kind.contains("class")
        || kind.contains("module")
        || kind.contains("namespace")
        || matches!(
            kind,
            "impl_item" | "trait_item" | "mod_item" | "declaration_list" | "ambient_declaration"
        )
}

fn is_block(kind: &str) -> bool {
    matches!(
        kind,
        "statement_block" | "block" | "switch_body" | "class_static_block" | "for_statement"
    )
}

fn is_text(kind: &str) -> bool {
    ["string", "comment", "template", "jsx_text", "char_literal"]
        .iter()
        .any(|part| kind.contains(part))
}

fn field<'t>(parent: Node<'t>, name: &str, child: Node<'t>) -> bool {
    parent.child_by_field_name(name) == Some(child)
}

fn ancestors(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    std::iter::successors(node.parent(), Node::parent)
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || byte >= 128
}

/// Whether a quoted text is a path that ends with the name, as in `"parse::it"`.
fn ends_path(quoted: &str, name: &str) -> bool {
    let path = quoted.trim_matches('"');
    path.bytes().all(|byte| is_word(byte) || byte == b':') && path.rsplit("::").next() == Some(name)
}

impl<'s> Finder<'s> {
    fn text(&self, node: Node<'_>) -> &'s str {
        self.source.get(node.byte_range()).unwrap_or_default()
    }

    fn read(&mut self, tree: &Tree) {
        let mut nodes = Vec::new();
        let mut scopes = HashMap::<String, Vec<Range<usize>>>::new();
        let mut cursor = tree.walk();
        'walk: loop {
            let node = cursor.node();
            if node.child_count() == 0 {
                let text = self.text(node);
                if is_text(node.kind()) {
                    // `#[serde(default = "name")]` calls the function it names.
                    if ancestors(node).any(|above| above.kind().contains("attribute_item"))
                        && let Some(name) = self.names.keys().find(|name| ends_path(text, name))
                    {
                        nodes.push((node, name.clone(), Some(NameRole::Value)));
                    }
                } else if node.is_named() && self.names.contains_key(text) {
                    let scope = self.local_scope(node);
                    // `let it = it();` hides the name only after the statement.
                    let binding = scope.is_some() && self.taken_from(node).is_none();
                    scopes.entry(text.to_owned()).or_default().extend(scope);
                    nodes.push((node, text.to_owned(), binding.then_some(NameRole::Local)));
                }
            } else if node.kind() == "wildcard_import" {
                self.open_import = true;
            } else if matches!(node.kind(), "import_statement" | "export_statement")
                && let Some(module) = node.child_by_field_name("source")
            {
                self.modules.push(module.byte_range());
            }
            if cursor.goto_first_child() {
                continue;
            }
            while !cursor.goto_next_sibling() {
                if !cursor.goto_parent() {
                    break 'walk;
                }
            }
        }
        for (node, name, known) in nodes {
            let span = node.byte_range();
            let role = if let Some(role) = known {
                role
            } else {
                let role = self.role(node, &name);
                let local = scopes
                    .get(&name)
                    .is_some_and(|scopes| scopes.iter().any(|scope| scope.contains(&span.start)))
                    && !matches!(role, NameRole::Member { .. } | NameRole::Import);
                match self.taken_from(node) {
                    Some(root) => NameRole::Member { root },
                    None if local => NameRole::Local,
                    None => role,
                }
            };
            self.sites.push(NameSite {
                original: self.names.get(&name).cloned().flatten(),
                name,
                line: node.start_position().row as u32 + 1,
                span,
                role,
            });
        }
    }

    /// The node that binds `node` through a pattern, and the last step below it.
    fn bound_by<'t>(&self, node: Node<'t>) -> Option<(Node<'t>, Node<'t>)> {
        let mut below = node;
        loop {
            let parent = below.parent()?;
            let through = match parent.kind() {
                "object_pattern" | "array_pattern" | "rest_pattern" | "tuple_pattern"
                | "ref_pattern" | "mut_pattern" | "reference_pattern" | "slice_pattern" => true,
                "pair_pattern" => field(parent, "value", below),
                "object_assignment_pattern" | "assignment_pattern" => field(parent, "left", below),
                "tuple_struct_pattern" | "struct_pattern" => !field(parent, "type", below),
                "field_pattern" => {
                    field(parent, "pattern", below) || below.kind().starts_with("shorthand")
                }
                "captured_pattern" => true,
                _ => return Some((parent, below)),
            };
            if !through {
                return None;
            }
            below = parent;
        }
    }

    /// Where a local binding hides the name, when `node` is one.
    fn local_scope(&self, node: Node<'_>) -> Option<Range<usize>> {
        let (binder, below) = self.bound_by(node)?;
        let nearest = |wanted: &dyn Fn(&str) -> bool| {
            ancestors(binder)
                .find(|above| wanted(above.kind()))
                .map(|above| above.byte_range())
        };
        let block = |from: Node<'_>| {
            ancestors(from)
                .find(|above| is_block(above.kind()))
                .map(|above| above.byte_range())
        };
        match binder.kind() {
            "variable_declarator" if field(binder, "name", below) => block(binder),
            "let_declaration" if field(binder, "pattern", below) => {
                let scope = block(binder)?;
                Some(binder.end_byte()..scope.end)
            }
            "let_condition" if field(binder, "pattern", below) => nearest(&|kind| {
                matches!(
                    kind,
                    "if_expression" | "while_expression" | "match_arm" | "block"
                )
            }),
            "for_expression" if field(binder, "pattern", below) => Some(binder.byte_range()),
            "for_in_statement" if field(binder, "left", below) => Some(binder.byte_range()),
            "catch_clause" if field(binder, "parameter", below) => Some(binder.byte_range()),
            "required_parameter" | "optional_parameter" | "parameter"
                if field(binder, "pattern", below) =>
            {
                nearest(&is_function)
            }
            "formal_parameters" | "closure_parameters" => nearest(&is_function),
            "arrow_function" if field(binder, "parameter", below) => Some(binder.byte_range()),
            // A function or an item declared inside a block.
            kind if declares(kind)
                && field(binder, "name", below)
                && !kind.contains("method")
                && !kind.contains("field")
                && !kind.contains("property") =>
            {
                block(binder)
            }
            _ => None,
        }
    }

    /// `const { name } = value` takes a member. The root is unknown when the
    /// value is no plain name.
    fn taken_from(&self, node: Node<'_>) -> Option<Option<String>> {
        let (binder, below) = self.bound_by(node)?;
        if binder.kind() != "variable_declarator"
            || below == node
            || !field(binder, "name", below)
            || ancestors(node)
                .take_while(|above| *above != binder)
                .all(|above| above.kind() != "object_pattern")
        {
            return None;
        }
        let value = binder.child_by_field_name("value")?;
        Some((value.kind() == "identifier").then(|| self.text(value).to_owned()))
    }

    fn role(&mut self, node: Node<'_>, name: &str) -> NameRole {
        let Some(parent) = node.parent() else {
            return NameRole::Value;
        };
        if let Some(statement) = ancestors(node).find(|above| {
            matches!(
                above.kind(),
                "import_statement"
                    | "export_clause"
                    | "use_declaration"
                    | "import_from_statement"
                    | "import_declaration"
                    | "import_spec"
            )
        }) {
            return self.import_role(node, parent, statement, name);
        }
        match parent.kind() {
            "jsx_closing_element" => return NameRole::Closing,
            "export_statement" => {
                return NameRole::Declaration {
                    default: true,
                    top: false,
                };
            }
            _ => {}
        }
        if ancestors(node).any(|above| above.kind() == "lifetime") {
            return NameRole::Local;
        }
        if declares(parent.kind()) && field(parent, "name", node) {
            let default = ancestors(node)
                .take(3)
                .find(|above| above.kind() == "export_statement")
                .is_some_and(|export| {
                    let mut cursor = export.walk();
                    export
                        .children(&mut cursor)
                        .any(|child| child.kind() == "default")
                });
            let top = ancestors(parent).all(|above| !holds_declarations(above.kind()));
            return NameRole::Declaration { default, top };
        }
        if let Some(role) = self.member_role(node, parent) {
            return role;
        }
        // `Name::new()` needs the type, and does not call it. Nor does `typeof name`
        // in a type.
        if node.kind() == "type_identifier"
            || ancestors(node).any(|above| above.kind() == "type_query")
            || parent.kind() == "scoped_identifier" && field(parent, "path", node)
        {
            return NameRole::Type;
        }
        NameRole::Value
    }

    fn member_role(&self, node: Node<'_>, parent: Node<'_>) -> Option<NameRole> {
        let root = |object: Option<Node<'_>>| NameRole::Member {
            root: object
                .filter(|object| object.kind() == "identifier")
                .map(|object| self.text(object).to_owned()),
        };
        if matches!(
            parent.kind(),
            "member_expression" | "field_expression" | "nested_identifier"
        ) && !field(parent, "object", node)
            && !field(parent, "value", node)
        {
            let object = parent
                .child_by_field_name("object")
                .or_else(|| parent.child_by_field_name("value"));
            return Some(root(object));
        }
        if parent.kind() == "token_tree" {
            // The arguments of a macro are a flat row of tokens.
            let before = node.prev_sibling();
            if before.is_some_and(|before| before.kind() == ".") {
                return Some(root(before.and_then(|before| before.prev_sibling())));
            }
            let key = node.next_sibling().is_some_and(|next| next.kind() == ":");
            return key.then_some(NameRole::Member { root: None });
        }
        matches!(
            node.kind(),
            "property_identifier" | "private_property_identifier" | "field_identifier"
        )
        .then_some(NameRole::Member { root: None })
    }

    fn import_role(
        &mut self,
        node: Node<'_>,
        parent: Node<'_>,
        statement: Node<'_>,
        name: &str,
    ) -> NameRole {
        let alias = parent.child_by_field_name("alias");
        let exported = match statement.kind() {
            "export_clause" => true,
            "use_declaration" => {
                let mut cursor = statement.walk();
                statement
                    .children(&mut cursor)
                    .any(|child| child.kind() == "visibility_modifier")
            }
            _ => false,
        };
        let on_the_way = ancestors(node)
            .take_while(|above| *above != statement)
            .scan(node, |below, above| {
                Some((std::mem::replace(below, above), above))
            })
            .any(|(below, above)| {
                matches!(above.kind(), "scoped_identifier" | "scoped_use_list")
                    && field(above, "path", below)
            });
        if on_the_way {
            return NameRole::Path;
        }
        // In `use a::name as other`, the name ends the path before `as`.
        let clause = ancestors(node).find(|above| above.kind() == "use_as_clause");
        let renamed = match (alias, clause) {
            (Some(alias), _) if alias != node && parent.kind() != "use_as_clause" => Some(alias),
            (_, Some(clause)) => clause.child_by_field_name("alias").filter(|alias| {
                *alias != node
                    && clause
                        .child_by_field_name("path")
                        .is_some_and(|path| path.end_byte() == node.end_byte())
            }),
            _ => None,
        };
        if let Some(alias) = renamed {
            if self.text(alias) != name {
                if exported {
                    return NameRole::Renamed;
                }
                self.aliases
                    .push((self.text(alias).to_owned(), name.to_owned()));
            }
            return NameRole::Import;
        }
        if statement.kind() == "export_clause" {
            // Another declaration leaves the file under this name.
            if alias == Some(node) {
                return NameRole::Renamed;
            }
            let forwards = statement
                .parent()
                .is_some_and(|export| export.child_by_field_name("source").is_some());
            return if forwards {
                NameRole::Import
            } else if self.names.get(name).is_some_and(Option::is_some) {
                NameRole::Renamed
            } else {
                NameRole::Export
            };
        }
        NameRole::Import
    }
}

fn is_word_char(next: char) -> bool {
    next.is_alphanumeric() || next == '_'
}

/// Every place where `name` stands as a word, as in `$name`, `"\nname"` or `r#name`.
pub fn mentions<'a>(text: &'a str, name: &'a str) -> impl Iterator<Item = Range<usize>> + 'a {
    text.match_indices(name).filter_map(move |(at, _)| {
        let end = at + name.len();
        let mut before = text[..at].chars().rev();
        let left = match before.next() {
            Some(last) if is_word_char(last) => {
                last.is_ascii_alphabetic() && before.next() == Some('\\')
            }
            _ => true,
        };
        (left && !text[end..].starts_with(is_word_char)).then_some(at..end)
    })
}

/// Who can use a declaration without naming it in a way that a reader of the
/// checkout sees.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Openness {
    /// Decorators, attributes, annotations and the like on the declaration, or on
    /// what it stands in.
    pub marks: Vec<String>,
    pub export: Export,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Export {
    /// Only its file, class or package can name it.
    Private,
    /// The whole crate can, and nothing outside.
    Internal,
    /// Other packages can, or it is not known that they cannot.
    #[default]
    Public,
}

/// Rust attributes that the language itself defines and that call nothing.
const INERT: &[&str] = &[
    "allow",
    "cfg",
    "cold",
    "deny",
    "deprecated",
    "doc",
    "expect",
    "forbid",
    "inline",
    "must_use",
    "track_caller",
    "warn",
];

fn is_mark(kind: &str) -> bool {
    !kind.starts_with("jsx")
        && ["decorator", "attribute", "annotation", "pragma", "declspec"]
            .iter()
            .any(|part| kind.contains(part))
        // `name: Type` in Python and TypeScript.
        && kind != "type_annotation"
}

/// One parsed file, to ask about many declarations in it.
pub struct ParsedFile<'a> {
    path: &'a str,
    source: &'a str,
    language: &'a str,
    parsed: Cow<'a, str>,
    tree: Tree,
}

impl<'a> ParsedFile<'a> {
    pub fn new(parsers: &'a LanguageRegistry, path: &'a str, source: &'a str) -> Option<Self> {
        let (language, parsed, tree) = parse(parsers, path, source)?;
        Some(Self {
            path,
            source,
            language,
            parsed,
            tree,
        })
    }

    /// How open the declaration is whose name first stands in `span`. A language that
    /// this function does not know leaves it public.
    pub fn openness(&self, name: &str, span: Range<usize>) -> Openness {
        let mut open = Openness::default();
        let finder = Finder {
            source: &self.parsed,
            ..Finder::default()
        };
        let Some(node) = named_leaf(&finder, self.tree.root_node(), name, &span) else {
            return open;
        };
        let mut marks = BTreeSet::new();
        let mut declaration = node;
        for above in ancestors(node) {
            if above.parent().is_none() {
                break;
            }
            if above.start_byte() <= span.start && declaration.start_byte() > span.start
                || above.start_byte() == span.start
            {
                declaration = above;
            }
            collect_marks(&finder, above, node, &mut marks);
        }
        let rust = self.language == "Rust";
        marks.retain(|mark| !(rust && INERT.contains(&mark.as_str())));
        let before = self
            .source
            .get(span.start..node.start_byte())
            .unwrap_or_default();
        if marks.is_empty() {
            marks.extend(line_marks(self.source, declaration.start_byte(), rust));
        }
        if before.contains("__attribute__") || before.contains("__declspec") {
            marks.insert("__attribute__".to_owned());
        }
        if rust && before.contains("extern ") {
            marks.insert("extern".to_owned());
        }
        open.marks = marks.into_iter().collect();
        open.export = export(
            &finder,
            self.path,
            self.language,
            node,
            before,
            self.tree.root_node(),
        );
        open
    }
}

/// Marks that a grammar may hide in comments or not know, by how a line looks.
fn line_marks(source: &str, start: usize, rust: bool) -> Vec<String> {
    let line_start = source[..start].rfind('\n').map_or(0, |at| at + 1);
    source[..line_start]
        .lines()
        .rev()
        .map(str::trim)
        .take_while(|line| !line.is_empty())
        .filter(|line| {
            !rust
                && (line.starts_with('@')
                    || line.starts_with('[')
                    || line.starts_with("#[")
                    || line.starts_with("//go:")
                    || line.starts_with("//export")
                    || line.starts_with("#pragma"))
        })
        .map(|line| line.chars().take(40).collect())
        .collect()
}

fn named_leaf<'t>(
    finder: &Finder<'_>,
    root: Node<'t>,
    name: &str,
    span: &Range<usize>,
) -> Option<Node<'t>> {
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        let inside = node.end_byte() > span.start && node.start_byte() < span.end;
        if inside && node.child_count() == 0 && finder.text(node) == name {
            return Some(node);
        }
        if inside && cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return None;
            }
        }
    }
}

fn collect_marks(
    finder: &Finder<'_>,
    node: Node<'_>,
    name: Node<'_>,
    marks: &mut BTreeSet<String>,
) {
    let mut add = |mark: Node<'_>| {
        let text = finder.text(mark);
        let word = text
            .trim_start_matches(|next: char| !(next.is_alphanumeric() || next == '_'))
            .split(|next: char| !(next.is_alphanumeric() || matches!(next, '_' | '.' | ':')))
            .next()
            .unwrap_or_default();
        marks.insert(if word.is_empty() {
            text.chars().take(40).collect()
        } else {
            word.to_owned()
        });
    };
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.start_byte() >= name.start_byte() {
            break;
        }
        if is_mark(child.kind()) {
            add(child);
        } else if child.kind().contains("modifier") {
            let mut inner = child.walk();
            child
                .children(&mut inner)
                .filter(|part| is_mark(part.kind()))
                .for_each(&mut add);
        }
    }
    let mut before = node.prev_sibling();
    while let Some(sibling) = before {
        if is_mark(sibling.kind()) && !sibling.kind().contains("inner") {
            add(sibling);
        } else if !sibling.kind().contains("comment") {
            break;
        }
        before = sibling.prev_sibling();
    }
}

fn export(
    finder: &Finder<'_>,
    path: &str,
    language: &str,
    name: Node<'_>,
    before: &str,
    root: Node<'_>,
) -> Export {
    let text = finder.text(name);
    let words = |wanted: &[&str]| {
        before
            .split(|next: char| !(next.is_alphanumeric() || next == '_'))
            .any(|word| wanted.contains(&word))
    };
    match language {
        "TypeScript" => {
            let mut cursor = root.walk();
            let kinds = root
                .children(&mut cursor)
                .map(|child| child.kind())
                .collect::<Vec<_>>();
            // A script without imports and exports shares what it declares.
            let module = kinds
                .iter()
                .any(|kind| matches!(*kind, "import_statement" | "export_statement"));
            let exported = ancestors(name).any(|above| above.kind() == "export_statement");
            let leaves = finder.source.contains("exports") || finder.source.contains("export {");
            if module && !exported && !leaves {
                Export::Private
            } else {
                Export::Public
            }
        }
        "Rust" if text == "main" => Export::Public,
        "Rust" => {
            let visibility = ancestors(name)
                .take(1)
                .filter_map(|item| {
                    let mut cursor = item.walk();
                    item.children(&mut cursor)
                        .find(|child| child.kind() == "visibility_modifier")
                        .map(|child| finder.text(child).to_owned())
                })
                .next();
            match visibility.as_deref() {
                None => Export::Private,
                Some("pub") => Export::Public,
                Some(_) => Export::Internal,
            }
        }
        "Go" if matches!(text, "main" | "init") || path.ends_with("_test.go") => Export::Public,
        "Go" if text.starts_with(char::is_uppercase) => {
            let own = path.split('/').any(|part| part == "internal")
                || finder
                    .source
                    .lines()
                    .any(|line| line.trim() == "package main");
            if own {
                Export::Internal
            } else {
                Export::Public
            }
        }
        "Go" => Export::Private,
        "Python" if text.starts_with('_') && !text.starts_with("__") => Export::Private,
        "C" | "C++" if words(&["static"]) => Export::Private,
        "Java" | "Kotlin" | "C#" | "Swift" | "Scala" | "PHP"
            if words(&["private", "fileprivate"]) =>
        {
            Export::Private
        }
        _ => Export::Public,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roles(path: &str, source: &str, name: &str) -> Vec<String> {
        let found = name_sites(
            &LanguageRegistry::new(),
            path,
            source,
            &BTreeSet::from([name]),
        )
        .expect("a parser for the file");
        found
            .sites
            .iter()
            .map(|site| {
                let role = match &site.role {
                    NameRole::Member { root } => {
                        format!("Member({})", root.as_deref().unwrap_or("?"))
                    }
                    NameRole::Declaration { default: true, .. } => "Default".to_owned(),
                    NameRole::Declaration { default: false, .. } => "Declaration".to_owned(),
                    role => format!("{role:?}"),
                };
                format!("{}:{role}", site.line)
            })
            .collect()
    }

    #[test]
    fn typescript_sites_keep_locals_members_and_values_apart() {
        let source = "import { it, that as x } from './a';\n\
            it(); [it]; const y = { it };\n\
            function f(it: number) { return it; }\n\
            a.it(); const key = { it: 1 }; a.b.it;\n\
            const { it: z } = a;\n\
            // it\n\
            const text = 'it' + `it ${it}`;\n\
            export { it };\n\
            function g(q = it) { { const it = 1; it; } it; }\n\
            const w = <it.X></it.X>;\n\
            let v: typeof it;\n";
        assert_eq!(
            roles("a.tsx", source, "it"),
            [
                "1:Import",
                "2:Value",
                "2:Value",
                "2:Value",
                "3:Local",
                "3:Local",
                "4:Member(a)",
                "4:Member(?)",
                "4:Member(?)",
                "5:Member(?)",
                "7:Value",
                "8:Export",
                "9:Value",
                "9:Local",
                "9:Local",
                "9:Value",
                "10:Value",
                "10:Value",
                "11:Type",
            ]
        );
    }

    #[test]
    fn a_name_that_leaves_or_enters_a_file_differently_is_followed_or_disclosed() {
        let aliased = "import { it as other } from './a';\nother(); [other];\nexport { other };\n";
        assert_eq!(
            roles("a.ts", aliased, "it"),
            ["1:Import", "1:Import", "2:Value", "2:Value", "3:Renamed"]
        );
        assert_eq!(
            roles("a.ts", "export { it as that } from './a';\n", "it"),
            ["1:Renamed"]
        );
        assert_eq!(
            roles("a.ts", "export default function it() {}\n", "it"),
            ["1:Default"]
        );
        assert_eq!(
            roles("a.ts", "const { it } = await import('./a');\nit();\n", "it"),
            ["1:Member(?)", "2:Value"]
        );
        assert_eq!(
            roles(
                "a.rs",
                "pub use a::it as that;\nuse b::it as those;\nfn f() { those(); }\n",
                "it"
            ),
            ["1:Renamed", "2:Import", "2:Import", "3:Value"]
        );
    }

    #[test]
    fn rust_sites_see_through_macros_attributes_and_nested_scopes() {
        let source = "pub fn it() {}\n\
            #[serde(default = \"it\")]\n\
            struct S { it: u8 }\n\
            fn f(s: S) { s.it; vec![it(1), s.it, S { it: 1 }]; map(it); }\n\
            fn g() { let it = it(); it; }\n\
            fn h() { it(); fn it() {} }\n\
            mod tests { use super::it; }\n";
        assert_eq!(
            roles("a.rs", source, "it"),
            [
                "1:Declaration",
                "2:Value",
                "3:Declaration",
                "4:Member(s)",
                "4:Value",
                "4:Member(s)",
                "4:Member(?)",
                "4:Value",
                "5:Local",
                "5:Value",
                "5:Local",
                "6:Local",
                "6:Local",
                "7:Import",
            ]
        );
        let paths =
            "#[error(\"no it here\")]\n#[with(\"a::it\")]\nuse it::{a, b};\nuse a::it::b;\n";
        assert_eq!(roles("a.rs", paths, "it"), ["2:Value", "3:Path", "4:Path"]);
    }

    #[test]
    fn what_can_reach_a_declaration_from_outside() {
        let look = |path: &str, source: &str| {
            let at = source.rfind("it").expect("the name");
            let start = source[..at].rfind('\n').map_or(0, |line| line + 1);
            let open = ParsedFile::new(&LanguageRegistry::new(), path, source)
                .map(|file| file.openness("it", start..source.len()))
                .unwrap_or_default();
            (open.export, open.marks.join(","))
        };
        let none = String::new;
        let public = Export::Public;
        assert_eq!(
            look("a.ts", "import x from 'x';\nfunction it() {}"),
            (Export::Private, none())
        );
        assert_eq!(
            look("a.ts", "import x from 'x';\nexport function it() {}"),
            (public, none())
        );
        assert_eq!(look("a.ts", "function it() {}"), (public, none()));
        assert_eq!(
            look(
                "a.js",
                "import x from 'x';\nfunction it() {}\nmodule.exports = {}"
            )
            .0,
            public
        );
        assert_eq!(
            look("a.ts", "@Injectable()\nexport class it {}").1,
            "Injectable"
        );
        assert_eq!(
            look("a.py", "@app.route('/')\ndef it(): pass"),
            (public, "app.route".into())
        );
        assert_eq!(
            look("a.py", "@login\n@cached\ndef it(): pass")
                .1
                .matches("cached")
                .count(),
            1
        );
        assert_eq!(
            look("a.rs", "#[inline]\nfn it() {}"),
            (Export::Private, none())
        );
        assert_eq!(
            look("a.rs", "#[inline]\n#[napi]\npub(crate) fn it() {}"),
            (Export::Internal, "napi".into())
        );
        assert_eq!(
            look("a.rs", "#[pymethods]\nimpl S {\nfn it() {}\n}").1,
            "pymethods"
        );
        assert_eq!(
            look("a.go", "package a\n\nfunc it() {}"),
            (Export::Private, none())
        );
        assert_eq!(
            look("a.go", "package a\n\n//go:linkname x\nfunc it() {}").1,
            "//go:linkname x"
        );
        assert_eq!(
            look("a.c", "static int it(void) { return 0; }").0,
            Export::Private
        );
        assert_eq!(look("a.c", "int it(void) { return 0; }").0, public);
        assert!(
            look("A.java", "class A {\n@Bean\nprivate void it() {}\n}")
                .1
                .contains("Bean")
        );
        assert_eq!(look("a.zig", "fn it() {}").0, public);
    }

    #[test]
    fn a_mention_is_a_word_in_any_text() {
        let found = |text: &str| mentions(text, "used").count();
        for text in [
            "used",
            "$used",
            "a.used()",
            "r#used",
            "'pkg.used'",
            "\"\\nused\"",
            "“used”",
            "used-by",
            "$(used)",
            "@used",
            "used$",
        ] {
            assert_eq!(found(text), 1, "{text}");
        }
        for text in ["unused", "used_up", "usedé", "2used", "Used"] {
            assert_eq!(found(text), 0, "{text}");
        }
    }
}
