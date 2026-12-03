use todo_core::Project;

use crate::uri::normalize_uri;

pub const UNKNOWN_PROJECT_ID: &str = "unknown";
pub const UNKNOWN_PROJECT_NAME: &str = "Unknown";

/// Resolve target project ID:
/// 1. Match by `project_name` if provided.
/// 2. Match by canonical location `project_uri` against `project.path`.
/// 3. Fallback to the built-in `Unknown` project (`"unknown"`).
pub fn resolve_project_id(
    projects: &[Project],
    project_name: Option<&str>,
    project_uri: &str,
    home: Option<&str>,
) -> String {
    if let Some(name) = project_name.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = projects.iter().find(|p| p.name.trim() == name) {
            return found.id.clone();
        }
    }

    for project in projects {
        let Some(raw_path) = project.path.as_deref().map(str::trim).filter(|s| !s.is_empty())
        else {
            continue;
        };
        if raw_path == project_uri {
            return project.id.clone();
        }
        if let Ok(normalized) = normalize_uri(raw_path, home) {
            if normalized == project_uri {
                return project.id.clone();
            }
        }
    }

    UNKNOWN_PROJECT_ID.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(id: &str, name: &str, path: Option<&str>) -> Project {
        let mut p = Project::new(id, name);
        p.path = path.map(str::to_string);
        p
    }

    #[test]
    fn resolves_by_name_first_then_uri_then_unknown() {
        let projects = vec![
            project("p1", "Alpha", Some("file:///data/alpha")),
            project("p2", "Beta", Some("ssh://nm105/srv/beta")),
            project("p3", "Legacy", Some("/data/legacy/")),
        ];

        // 1. project_name takes precedence over project_path URI
        assert_eq!(
            resolve_project_id(&projects, Some("Beta"), "file:///data/alpha", None),
            "p2"
        );

        // 2. Falls back to URI if project_name is None or unmatched
        assert_eq!(
            resolve_project_id(&projects, None, "file:///data/alpha", None),
            "p1"
        );
        assert_eq!(
            resolve_project_id(&projects, Some("NonExistent"), "ssh://nm105/srv/beta", None),
            "p2"
        );
        // Normalizes legacy bare path stored in DB
        assert_eq!(
            resolve_project_id(&projects, None, "file:///data/legacy", None),
            "p3"
        );

        // 3. Falls back to "unknown" when neither matches
        assert_eq!(
            resolve_project_id(&projects, Some("Other"), "file:///data/other", None),
            "unknown"
        );
    }
}
