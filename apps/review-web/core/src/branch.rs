//! 分支选择：从叶子沿 `parentId` 回溯到根，与 pi 的 `_buildIndex` 一致。
//!
//! 文件是树，同一 `parentId` 可有多个子节点，还可能有多个根。叶子是最后一个非 label 的
//! 带 id 条目。没有 id 的行没有树上的位置，按原顺序保留。

use std::collections::{HashMap, HashSet};

use crate::lines::Kind;

/// 一行的树位置。
#[derive(Clone, Debug)]
pub struct Node<'a> {
    pub index: usize,
    pub id: Option<&'a [u8]>,
    pub parent_id: Option<Option<&'a [u8]>>,
    pub kind: Kind,
}

/// 返回在主线上的行下标，升序。
pub fn mainline(nodes: &[Node<'_>]) -> Vec<usize> {
    let mut by_id: HashMap<&[u8], usize> = HashMap::with_capacity(nodes.len());
    for (index, node) in nodes.iter().enumerate() {
        if let Some(id) = node.id {
            by_id.entry(id).or_insert(index);
        }
    }
    if by_id.is_empty() {
        return (0..nodes.len()).collect();
    }

    // 叶子：最后一个带 id 且不是 label 的条目。
    let mut cursor: Option<&[u8]> = None;
    for node in nodes.iter().rev() {
        if node.id.is_some() && node.kind != Kind::Label {
            cursor = node.id;
            break;
        }
    }

    let mut on_branch: HashSet<usize> = HashSet::with_capacity(nodes.len());
    let mut visited: HashSet<&[u8]> = HashSet::new();
    while let Some(id) = cursor {
        if !visited.insert(id) {
            break;
        }
        let Some(&index) = by_id.get(id) else { break };
        on_branch.insert(index);
        cursor = match nodes[index].parent_id {
            Some(Some(p)) => Some(p),
            _ => None,
        };
    }

    let mut out = Vec::with_capacity(nodes.len());
    for (index, node) in nodes.iter().enumerate() {
        if on_branch.contains(&index) || node.id.is_none() {
            out.push(index);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(index: usize, id: Option<&str>, parent: Option<Option<&str>>, kind: Kind) -> Node<'static> {
        // 测试里用泄漏的字符串，生命周期对得上
        let leak = |s: &str| -> &'static [u8] { Box::leak(s.as_bytes().to_vec().into_boxed_slice()) };
        Node {
            index,
            id: id.map(leak),
            parent_id: parent.map(|p| p.map(leak)),
            kind,
        }
    }

    #[test]
    fn follows_leaf_to_root_and_drops_sibling_fork() {
        let nodes = vec![
            node(0, Some("u1"), Some(None), Kind::User),
            node(1, Some("a1"), Some(Some("u1")), Kind::Assistant),
            node(2, Some("x1"), Some(Some("u1")), Kind::User),
            node(3, Some("x2"), Some(Some("x1")), Kind::Assistant),
            node(4, Some("u2"), Some(Some("a1")), Kind::User),
            node(5, Some("a2"), Some(Some("u2")), Kind::Assistant),
        ];
        assert_eq!(mainline(&nodes), vec![0, 1, 4, 5]);
    }

    #[test]
    fn label_at_tail_is_not_the_leaf() {
        let nodes = vec![
            node(0, Some("u1"), Some(None), Kind::User),
            node(1, Some("a1"), Some(Some("u1")), Kind::Assistant),
            node(2, Some("l1"), Some(Some("a1")), Kind::Label),
        ];
        assert_eq!(mainline(&nodes), vec![0, 1]);
    }

    #[test]
    fn rows_without_id_are_kept_in_order() {
        let nodes = vec![
            node(0, None, None, Kind::Other),
            node(1, Some("u1"), Some(None), Kind::User),
            node(2, None, None, Kind::Other),
        ];
        assert_eq!(mainline(&nodes), vec![0, 1, 2]);
    }

    #[test]
    fn cycle_terminates() {
        let nodes = vec![
            node(0, Some("a"), Some(Some("b")), Kind::User),
            node(1, Some("b"), Some(Some("a")), Kind::User),
        ];
        assert_eq!(mainline(&nodes), vec![0, 1]);
    }
}
