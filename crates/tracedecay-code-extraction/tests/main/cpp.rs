use tracedecay_code_extraction::CppExtractor;
use tracedecay_code_extraction::LanguageExtractor;
use tracedecay_domain::*;

// Inlined rather than `mod`: `include!` splices the shared docstring helpers
// into this module's own namespace, so the tests below call them unqualified
// without each extractor module re-declaring the support module.
include!("support/docstrings.rs");
include!("support/edges.rs");

#[test]
fn test_cpp_file_node_is_root() {
    let source = r#"
int main() {
    return 0;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("test.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let files: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::File)
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].name, "test.cpp");
}

#[test]
fn test_cpp_function_definition() {
    let source = r#"
int add(int a, int b) {
    return a + b;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("math.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "add");
    assert!(fns[0].signature.is_some());
    let sig = fns[0].signature.as_ref().unwrap();
    assert!(sig.contains("int add(int a, int b)"), "signature: {}", sig);
}

#[test]
fn test_cpp_class_with_methods_and_fields() {
    let source = r#"
class Dog {
public:
    int age;
    void bark() {
        // woof
    }
private:
    int secret;
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("dog.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let classes: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Class)
        .collect();
    assert_eq!(classes.len(), 1);
    assert_eq!(classes[0].name, "Dog");

    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();
    assert_eq!(methods.len(), 1, "methods: {:?}", methods);
    assert_eq!(methods[0].name, "bark");
    assert_eq!(methods[0].visibility, Visibility::Pub);

    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(fields.len(), 2, "fields: {:?}", fields);

    let age_field = fields.iter().find(|f| f.name == "age").expect("age field");
    assert_eq!(age_field.visibility, Visibility::Pub);

    let secret_field = fields
        .iter()
        .find(|f| f.name == "secret")
        .expect("secret field");
    assert_eq!(secret_field.visibility, Visibility::Private);
}

#[test]
fn test_cpp_constructor_and_destructor() {
    let source = r#"
class Foo {
public:
    Foo() {}
    Foo(int x) {}
    ~Foo() {}
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("foo.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let constructors: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Constructor)
        .collect();
    assert_eq!(
        constructors
            .iter()
            .map(|x| x.name.as_str())
            .collect::<Vec<_>>(),
        ["Foo", "Foo"]
    );

    // Destructor can also be a Method with special name
    let destructors: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method && n.name.starts_with('~'))
        .collect();
    assert_eq!(destructors.len(), 1, "destructors: {:?}", destructors);
}

#[test]
fn test_cpp_namespace() {
    let source = r#"
namespace mylib {
    void helper() {}
    int value = 42;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("lib.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let namespaces: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Namespace)
        .collect();
    assert_eq!(namespaces.len(), 1);
    assert_eq!(namespaces[0].name, "mylib");

    // Namespace should contain the function
    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [
            ("lib.cpp", "mylib"),
            ("mylib", "helper"),
            ("mylib", "value")
        ]
    );

    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "helper");
}

#[test]
fn test_cpp_template() {
    let source = r#"
template <typename T>
T maximum(T a, T b) {
    return (a > b) ? a : b;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("tmpl.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let templates: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Template)
        .collect();
    assert_eq!(templates.len(), 1, "templates: {:?}", templates);
    assert_eq!(templates[0].name, "maximum");
}

#[test]
fn test_cpp_virtual_methods() {
    let source = r#"
class Shape {
public:
    virtual void draw() {}
    virtual double area() = 0;
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("shape.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .collect();

    let abstract_methods: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::AbstractMethod)
        .collect();

    // draw is a virtual method, area is abstract (pure virtual)
    assert_eq!(methods.len(), 1, "methods: {:?}", methods);
    assert_eq!(methods[0].name, "draw");

    assert_eq!(
        abstract_methods.len(),
        1,
        "abstract_methods: {:?}",
        abstract_methods
    );
    assert_eq!(abstract_methods[0].name, "area");
}

#[test]
fn test_cpp_access_specifiers() {
    let source = r#"
class Widget {
    int default_priv;
public:
    int pub_field;
protected:
    int prot_field;
private:
    int priv_field;
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("widget.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    assert_eq!(fields.len(), 4, "fields: {:?}", fields);

    let default_priv = fields
        .iter()
        .find(|f| f.name == "default_priv")
        .expect("default_priv");
    assert_eq!(default_priv.visibility, Visibility::Private);

    let pub_field = fields
        .iter()
        .find(|f| f.name == "pub_field")
        .expect("pub_field");
    assert_eq!(pub_field.visibility, Visibility::Pub);

    let prot_field = fields
        .iter()
        .find(|f| f.name == "prot_field")
        .expect("prot_field");
    assert_eq!(prot_field.visibility, Visibility::PubSuper);

    let priv_field = fields
        .iter()
        .find(|f| f.name == "priv_field")
        .expect("priv_field");
    assert_eq!(priv_field.visibility, Visibility::Private);
}

#[test]
fn test_cpp_inheritance() {
    let source = r#"
class Animal {
public:
    void eat() {}
};

class Dog : public Animal {
public:
    void bark() {}
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("animals.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let classes: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Class)
        .collect();
    assert_eq!(classes.len(), 2, "classes: {:?}", classes);

    // Dog should have an Extends unresolved ref to Animal
    let extends_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Extends)
        .collect();
    assert!(extends_refs.iter().any(|r| r.reference_name == "Animal"));
}

#[test]
fn test_cpp_struct_default_public() {
    let source = r#"
struct Point {
    int x;
    int y;
    void print() {}
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("point.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let structs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Struct)
        .collect();
    assert_eq!(structs.len(), 1);
    assert_eq!(structs[0].name, "Point");

    // Struct members default to public
    let fields: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Field)
        .collect();
    for field in &fields {
        assert_eq!(
            field.visibility,
            Visibility::Pub,
            "struct field {} should be public",
            field.name
        );
    }
}

#[test]
fn test_cpp_enum() {
    let source = r#"
enum Color {
    RED,
    GREEN,
    BLUE
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("color.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let enums: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Enum)
        .collect();
    assert_eq!(enums.len(), 1);
    assert_eq!(enums[0].name, "Color");

    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(variants.len(), 3);
    assert!(variants.iter().any(|v| v.name == "RED"));
    assert!(variants.iter().any(|v| v.name == "GREEN"));
    assert!(variants.iter().any(|v| v.name == "BLUE"));
}

#[test]
fn test_cpp_union() {
    let source = r#"
union Data {
    int i;
    float f;
    char c;
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("data.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let unions: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Union)
        .collect();
    assert_eq!(unions.len(), 1);
    assert_eq!(unions[0].name, "Data");
}

#[test]
fn test_cpp_typedef() {
    let source = r#"
typedef unsigned long ulong;
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("types.hpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let typedefs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Typedef)
        .collect();
    assert_eq!(typedefs.len(), 1);
    assert_eq!(typedefs[0].name, "ulong");
}

#[test]
fn test_cpp_preprocessor_and_include() {
    let source = r#"
#define MAX_SIZE 1024
#include <iostream>
#include "myheader.h"
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("main.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let macros: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::PreprocessorDef)
        .collect();
    assert_eq!(macros.len(), 1);
    assert_eq!(macros[0].name, "MAX_SIZE");

    let includes: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Include)
        .collect();
    assert_eq!(includes.len(), 2);
}

#[test]
fn test_cpp_using_declaration() {
    let source = r#"
using namespace std;
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("main.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let uses: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Use)
        .collect();
    assert_eq!(uses.len(), 1, "nodes: {:?}", result.nodes);
}

/// Every comment style C++ must lift into a function docstring. The table is a
/// fixed-size array, so it can never iterate empty.
#[test]
fn test_cpp_docstring_comment_styles() {
    let cases: [(&str, &str, &[&str]); 3] = [
        (
            "block comment",
            r#"
/* Adds two integers together. */
int add(int a, int b) {
    return a + b;
}
"#,
            &["Adds two integers"],
        ),
        (
            "line comment",
            r#"
// Multiplies two numbers.
int mul(int a, int b) {
    return a * b;
}
"#,
            &["Multiplies two numbers"],
        ),
        (
            "triple slash",
            r#"
/// Divides two numbers.
/// Returns the quotient.
int divide(int a, int b) {
    return a / b;
}
"#,
            &["Divides two numbers", "Returns the quotient"],
        ),
    ];

    for (style, source, expected) in cases {
        let extractor = CppExtractor;
        let result = extractor.extract_artifact("math.cpp", source).result;
        assert_node_docstring(style, &result, NodeKind::Function, None, expected);
    }
}

#[test]
fn test_cpp_call_site_tracking() {
    let source = r#"
int helper(int x) {
    return x * 2;
}

int main() {
    int result = helper(5);
    return 0;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("main.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let call_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Calls)
        .collect();
    assert!(
        call_refs.iter().any(|r| r.reference_name == "helper"),
        "should have call refs for helper, got: {call_refs:?}"
    );
}

#[test]
fn test_cpp_contains_edges() {
    let source = r#"
void foo() {}
void bar() {}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("test.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    assert_eq!(
        edge_pairs(&result, EdgeKind::Contains),
        [("test.cpp", "foo"), ("test.cpp", "bar")]
    );
}

#[test]
fn test_cpp_contains_edges_class_to_members() {
    let source = r#"
class Rect {
public:
    int width;
    int height;
    int area() { return width * height; }
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("rect.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let class_node = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Class && n.name == "Rect")
        .expect("should have Rect class");

    let contains_from_class: Vec<_> = result
        .edges
        .iter()
        .filter(|e| e.kind == EdgeKind::Contains && e.source == class_node.id)
        .collect();
    // 2 fields + 1 method = 3
    assert_eq!(
        contains_from_class.len(),
        3,
        "Rect should contain 3 members, got: {:?}",
        contains_from_class
    );
}

#[test]
fn test_cpp_static_function_private() {
    let source = r#"
static int helper(int x) {
    return x * 2;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("utils.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "helper");
    assert_eq!(fns[0].visibility, Visibility::Private);
}

#[test]
fn test_cpp_non_static_function_pub() {
    let source = r#"
int public_func() {
    return 42;
}
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("api.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let fns: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Function)
        .collect();
    assert_eq!(fns.len(), 1);
    assert_eq!(fns[0].name, "public_func");
    assert_eq!(fns[0].visibility, Visibility::Pub);
}

#[test]
fn test_cpp_template_class() {
    let source = r#"
template <typename T>
class Container {
public:
    T value;
    T get() { return value; }
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("container.hpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let templates: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Template)
        .collect();
    assert_eq!(templates.len(), 1, "templates: {:?}", templates);
    assert_eq!(templates[0].name, "Container");
    let get = result.nodes.iter().find(|n| n.name == "get").unwrap();
    assert_eq!(get.kind, NodeKind::Method);
    assert_eq!(get.qualified_name, "container.hpp::Container::get");
    assert_eq!(get.visibility, Visibility::Pub);
    assert!(edge_pairs(&result, EdgeKind::Contains).contains(&("Container", "get")));
}

#[test]
fn test_cpp_enum_class() {
    let source = r#"
enum class Direction {
    Up,
    Down,
    Left,
    Right
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("direction.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let enums: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Enum)
        .collect();
    assert_eq!(enums.len(), 1);
    assert_eq!(enums[0].name, "Direction");

    let variants: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::EnumVariant)
        .collect();
    assert_eq!(variants.len(), 4);
}

#[test]
fn test_cpp_multiple_inheritance() {
    let source = r#"
class A {};
class B {};
class C : public A, public B {};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("multi.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let extends_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Extends)
        .collect();
    assert_eq!(
        extends_refs
            .iter()
            .map(|x| x.reference_name.as_str())
            .collect::<Vec<_>>(),
        ["A", "B"]
    );
    assert!(extends_refs.iter().any(|r| r.reference_name == "A"));
    assert!(extends_refs.iter().any(|r| r.reference_name == "B"));
}

#[test]
fn test_cpp_attributes_on_function_and_class() {
    let source = r#"
[[nodiscard]]
int getValue() { return 42; }

[[deprecated("use newFunc")]]
void oldFunc() {}

class [[nodiscard]] Result {
};
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("attr.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    // Should have 3 AnnotationUsage nodes: nodiscard, deprecated, nodiscard
    let annots: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::AnnotationUsage)
        .collect();
    assert_eq!(
        annots.iter().map(|x| x.name.as_str()).collect::<Vec<_>>(),
        ["nodiscard", "deprecated", "nodiscard"]
    );
    assert!(annots.iter().any(|a| a.name == "nodiscard"));
    assert!(annots.iter().any(|a| a.name == "deprecated"));

    // Should have Annotates edges.
    assert_eq!(
        edge_pairs(&result, EdgeKind::Annotates),
        [
            ("nodiscard", "getValue"),
            ("deprecated", "oldFunc"),
            ("nodiscard", "Result")
        ]
    );

    // Should have Annotates unresolved refs.
    let annot_refs: Vec<_> = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::Annotates)
        .collect();
    assert_eq!(
        annot_refs
            .iter()
            .map(|x| x.reference_name.as_str())
            .collect::<Vec<_>>(),
        ["nodiscard", "deprecated", "nodiscard"]
    );
}

#[test]
fn test_cpp_function_pointer_typedef() {
    let source = r#"
typedef int (*compare_fn)(const void *, const void *);
"#;
    let extractor = CppExtractor;
    let result = extractor.extract_artifact("types.hpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);

    let typedefs: Vec<_> = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Typedef)
        .collect();
    assert_eq!(typedefs.len(), 1, "typedef nodes: {:?}", typedefs);
    assert_eq!(typedefs[0].name, "compare_fn");
}

#[test]
fn test_cpp_docstring_needs_an_adjacent_own_line_comment() {
    let source = "// Section banner\n\nint detached() { return 0; }\nint x = 1; // trailing note\nint trailing() { return 0; }\n/// Adjacent doc.\nint documented() { return 0; }\n";
    let result = CppExtractor.extract_artifact("docs.cpp", source).result;
    assert!(result.errors.is_empty(), "errors: {:?}", result.errors);
    let docs: Vec<(&str, &str)> = result
        .nodes
        .iter()
        .filter_map(|n| Some((n.name.as_str(), n.docstring.as_deref()?)))
        .collect();
    assert_eq!(docs, [("documented", "Adjacent doc.")]);
}

#[test]
fn cpp_conditional_namespace_preserves_method_range_and_constructor_call() {
    let source = r#"BEGIN_NAMESPACE
#ifdef PLATFORM
namespace detail {
class system_message {
  static bool is_whitespace(wchar_t c) noexcept {
    return c == L' ';
  }
 public:
  explicit system_message(int count) : result_(count) {
    while (result_ != 0 && is_whitespace(message_[result_ - 1])) {
      --result_;
    }
  }
};
}
#endif
END_NAMESPACE
"#;
    let result = CppExtractor.extract_artifact("os.cc", source).result;
    let method = result
        .nodes
        .iter()
        .find(|n| n.name == "is_whitespace")
        .unwrap();
    assert_eq!(method.kind, NodeKind::Method);
    assert_eq!(method.visibility, Visibility::Private);
    assert_eq!(
        method.qualified_name,
        "os.cc::detail::system_message::is_whitespace"
    );
    assert_eq!(
        (
            method.start_line,
            method.start_column,
            method.end_line,
            method.end_column
        ),
        (4, 2, 6, 3)
    );
    let constructor = result
        .nodes
        .iter()
        .find(|n| n.kind == NodeKind::Constructor)
        .unwrap();
    assert_eq!(constructor.visibility, Visibility::Pub);
    let uses = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_name == "is_whitespace")
        .map(|r| (&r.from_node_id, &r.reference_kind, r.line, r.column))
        .collect::<Vec<_>>();
    assert_eq!(uses, [(&constructor.id, &EdgeKind::Calls, 9, 27)]);
}

#[test]
fn cpp_conditional_alternatives_keep_class_access_and_scope_separate() {
    let source = r#"namespace api {
#if TEST(guard)
class Guard {
#if ENABLED
 public:
  void first() {}
#elif OTHER
  void second() {}
#else
  void third() {}
#endif
  void after() {}
};
#else
void fallback() {}
#endif
}
"#;
    let result = CppExtractor.extract_artifact("guard.hpp", source).result;
    let methods = result
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Method)
        .map(|n| (n.name.as_str(), n.visibility.clone()))
        .collect::<Vec<_>>();
    assert_eq!(
        methods,
        [
            ("first", Visibility::Pub),
            ("second", Visibility::Private),
            ("third", Visibility::Private),
            ("after", Visibility::Private),
        ]
    );
    assert!(result.nodes.iter().any(|n| n.qualified_name == "guard.hpp::api::fallback" && n.kind == NodeKind::Function));
    assert!(
        result
            .unresolved_refs
            .iter()
            .all(|r| r.reference_name != "TEST")
    );
}

#[test]
fn cpp_callback_arguments_respect_namespaces_overloads_and_shadowing() {
    let source = r#"namespace suite {
static bool passed(int n) { return n > 0; }
static bool other(int n) { return n > 1; }
static bool other(float n) { return n > 1; }
}
namespace suite {
int Results::count() const {
  return CountIf(items, passed);
}
void setup() { ForEach(items, &passed); }
void shadow(bool (*passed)(int)) { CountIf(items, passed); }
void local() { auto passed = get(); CountIf(items, passed); }
void ignore() {
  CountIf(items, obj.passed);
  CountIf(items, other);
  auto nested = [] { CountIf(items, passed); };
}
}
namespace elsewhere { void start() { CountIf(items, passed); } }
"#;
    let result = CppExtractor.extract_artifact("suite.cc", source).result;
    let uses = result
        .unresolved_refs
        .iter()
        .filter(|r| r.reference_kind == EdgeKind::ValueUse)
        .map(|r| (r.reference_name.as_str(), r.line, r.column))
        .collect::<Vec<_>>();
    assert_eq!(uses, [("passed", 7, 24), ("passed", 9, 31)]);
    assert!(
        !result
            .unresolved_refs
            .iter()
            .any(|r| r.reference_name == "passed" && r.reference_kind == EdgeKind::Calls)
    );
}

#[test]
fn cpp_keyword_macro_owns_calls_after_grammar_repair() {
    let source = "void helper() {}\nTEST(xchar_test, enum) {\n  helper();\n}\n";
    let result = CppExtractor.extract_artifact("a.cc", source).result;
    let owner = result.nodes.iter().find(|n| n.name == "TEST").unwrap();
    let call = result
        .unresolved_refs
        .iter()
        .find(|r| r.reference_name == "helper")
        .unwrap();
    assert_eq!(call.from_node_id, owner.id);
    assert_eq!((call.line, call.column), (2, 2)); // zero-based source position
    assert_eq!(call.reference_kind, EdgeKind::Calls);
}
