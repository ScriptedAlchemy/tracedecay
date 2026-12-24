//! A local function is not a graph symbol, so its calls belong to the symbol
//! that encloses it. A name bound by that symbol, or by a type around it, is
//! withheld, because the file may declare an unrelated function of that name.

#[cfg(feature = "lang-lua")]
use tracedecay_code_extraction::LuaExtractor;
#[cfg(feature = "lang-php")]
use tracedecay_code_extraction::PhpExtractor;
use tracedecay_code_extraction::{
    KotlinExtractor, LanguageExtractor, ScalaExtractor, SwiftExtractor,
};
use tracedecay_domain::EdgeKind;

fn calls(extractor: &dyn LanguageExtractor, path: &str, source: &str, owner: &str) -> Vec<String> {
    let result = extractor.extract_artifact(path, source).result;
    assert!(result.errors.is_empty(), "{path}: {:?}", result.errors);
    let mut owners = result.nodes.iter().filter(|node| node.name == owner);
    let id = &owners.next().expect("owner is extracted").id;
    assert!(owners.next().is_none(), "{path}: {owner} is ambiguous");
    result
        .unresolved_refs
        .iter()
        .filter(|call| call.reference_kind == EdgeKind::Calls && &call.from_node_id == id)
        .map(|call| call.reference_name.clone())
        .collect()
}

#[test]
fn kotlin_local_function_calls_belong_to_the_enclosing_function() {
    let source = r#"
fun run(callback: () -> Unit) {
    fun local(ready: () -> Unit) {
        work()
        callback()
        ready()
        each { found -> found(); deep() }
    }
    fun String.extended() { member() }
    val listener = object : Listener {
        override fun changed() { inherited() }
    }
    local { }
    start()
}
"#;
    assert_eq!(
        calls(&KotlinExtractor, "run.kt", source, "run"),
        ["work", "each", "deep", "start"]
    );
}

#[test]
fn swift_local_function_calls_belong_to_the_enclosing_function() {
    let source = r#"
func run(callback: () -> Void, items: Store) {
    func local(ready: () -> Void) {
        work()
        callback()
        ready()
        if let found = lookup() {
            found()
        }
        items.append(1)
    }
    local(ready: {})
    start()
}
"#;
    // `items.append` would keep only `append`, which proves no callee.
    assert_eq!(
        calls(&SwiftExtractor, "run.swift", source, "run"),
        ["work", "lookup", "start"]
    );
}

#[test]
fn swift_local_function_keeps_calls_on_the_enclosing_self() {
    let source = r#"
class Page {
    func open() {
        func retry() {
            self.refresh()
        }
        retry()
        self.retry()
    }
}
"#;
    assert_eq!(
        calls(&SwiftExtractor, "Page.swift", source, "open"),
        ["refresh", "retry"]
    );
}

#[test]
fn scala_local_def_calls_belong_to_the_enclosing_definition() {
    let source = r#"
object Main {
  def run(callback: () => Unit): Unit = {
    def local(ready: () => Unit): Unit = {
      work()
      callback()
      ready()
      for (found <- lookup()) {
        found()
      }
    }
    val listener = new Listener {
      def changed(): Unit = {
        inherited()
      }
    }
    local(start())
  }
}
"#;
    assert_eq!(
        calls(&ScalaExtractor, "Main.scala", source, "run"),
        ["work", "lookup", "new Listener", "start"]
    );
}

#[test]
fn kotlin_local_function_withholds_properties_of_the_enclosing_types() {
    let source = r#"
class Page(val onOpen: () -> Unit, private var onClose: () -> Unit, plain: () -> Unit) {
    private val onSave: () -> Unit = {}

    companion object {
        val onShared: () -> Unit = {}
    }

    fun refresh() {}

    inner class Row(val onRow: () -> Unit) {
        fun show() {
            fun retry() {
                onOpen()
                onClose()
                onSave()
                onShared()
                onRow()
                plain()
                refresh()
            }
            retry()
        }
    }
}
"#;
    assert_eq!(
        calls(&KotlinExtractor, "Page.kt", source, "show"),
        ["plain", "refresh"]
    );
}

#[test]
fn swift_local_function_withholds_properties_of_the_enclosing_types() {
    let source = r#"
class Page {
    let onOpen: () -> Void
    var onSave: () -> Void = {}

    func refresh() {}

    func open() {
        func retry() {
            onOpen()
            self.onSave()
            refresh()
            self.refresh()
        }
        retry()
    }
}
"#;
    assert_eq!(
        calls(&SwiftExtractor, "Page.swift", source, "open"),
        ["refresh", "refresh"]
    );
}

#[test]
fn scala_local_def_withholds_members_of_the_enclosing_templates() {
    let source = r#"
class Page(onOpen: () => Unit)(val onClose: () => Unit) {
  private val onSave: () => Unit = () => ()
  var onEdit: () => Unit = () => ()

  def refresh(): Unit = {}

  class Row(onRow: () => Unit) {
    def show(): Unit = {
      def retry(): Unit = {
        onOpen()
        onClose()
        onSave()
        onEdit()
        onRow()
        refresh()
      }
      retry()
    }
  }
}
"#;
    assert_eq!(
        calls(&ScalaExtractor, "Page.scala", source, "show"),
        ["refresh"]
    );
}

#[cfg(feature = "lang-lua")]
#[test]
fn lua_nested_function_calls_belong_to_the_enclosing_function() {
    let source = r#"
function run(callback)
  local function helper(ready)
    work()
    callback()
    ready()
    for _, found in ipairs(items) do
      found()
    end
    conn:close()
  end
  helper(print)
  start()
end
"#;
    assert_eq!(
        calls(&LuaExtractor, "run.lua", source, "run"),
        ["work", "ipairs", "conn:close", "start"]
    );
}

#[cfg(feature = "lang-php")]
#[test]
fn php_nested_function_calls_belong_to_the_enclosing_function() {
    let source = r#"<?php
function run() {
    if (ready()) {
        function local($callback) {
            work();
            $callback();
            function deeper() {
                deep();
            }
        }
    }
    Local('trim');
    deeper();
    start();
}

class Page {
    public function open() {
        function retry() {
            refresh();
        }
        retry();
    }
}
"#;
    // A variable callee keeps its `$`, so it names no function.
    assert_eq!(
        calls(&PhpExtractor, "run.php", source, "run"),
        ["ready", "work", "$callback", "deep", "start"]
    );
    assert_eq!(calls(&PhpExtractor, "run.php", source, "open"), ["refresh"]);
}
