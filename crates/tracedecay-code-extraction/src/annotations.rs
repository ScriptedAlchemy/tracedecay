use tree_sitter::Node as TsNode;

pub(crate) fn scan_children_for_annotation_kinds<'tree>(
    node: TsNode<'tree>,
    accepted_kinds: &[&str],
    mut visit: impl FnMut(TsNode<'tree>),
) {
    for child in node.children(&mut node.walk()) {
        if child.kind() == "modifiers" {
            for modifier in child.children(&mut child.walk()) {
                if accepted_kinds.contains(&modifier.kind()) {
                    visit(modifier);
                }
            }
        }
    }
}
