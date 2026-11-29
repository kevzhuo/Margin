//! Moving files and folders to the system Trash.

use std::path::Path;

/// Move a file or folder to the system Trash. On failure, say why in words a
/// person can act on.
///
/// On macOS, Finder does the move, so "Put Back" works afterwards. Finder
/// refuses some items, though: iCloud Drive items that aren't downloaded to
/// this Mac (error -8013), or anything at all while Margin isn't allowed to
/// control Finder (-1743). macOS's own trash call doesn't go through Finder,
/// so it is tried before giving up.
pub fn move_to_trash(path: &Path) -> Result<(), String> {
    let result = trash::delete(path);
    #[cfg(target_os = "macos")]
    let result = result.or_else(|finder_error| {
        // Finder can report a failure and still finish (a timeout on a big folder).
        if let Ok(false) = path.try_exists() {
            return Ok(());
        }
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        let mut direct = trash::TrashContext::new();
        direct.set_delete_method(DeleteMethod::NsFileManager);
        // If this fails too, Finder's reason is the one worth explaining.
        direct.delete(path).map_err(|_| finder_error)
    });
    result.map_err(|e| explain(&e))
}

fn explain(error: &trash::Error) -> String {
    match error {
        trash::Error::Unknown { description } | trash::Error::Os { description, .. } => {
            explain_message(description)
        }
        other => explain_message(&other.to_string()),
    }
}

/// The reason in a trash error's message: Finder's own words without the
/// AppleScript around them, or what to do when it needs a download first.
fn explain_message(message: &str) -> String {
    if message.contains("(-8013)") || message.contains("needs to be downloaded") {
        return "It's in iCloud Drive and not fully downloaded to this Mac. \
                In Finder, right-click it and choose Download Now, then try again."
            .to_string();
    }
    // "… execution error: Finder got an error: <reason> (-1743)"
    let reason = match message.split_once("got an error: ") {
        Some((_, rest)) => {
            let rest = rest.trim();
            rest.rsplit_once(" (-").map_or(rest, |(reason, _)| reason)
        }
        None => message,
    };
    reason.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explains_an_icloud_item_that_is_not_downloaded() {
        // Finder's reply when asked to trash a folder holding iCloud placeholders.
        let finder = "The AppleScript exited with error. stderr: 29:96: execution error: \
                      Finder got an error: The operation can’t be completed because the item \
                      needs to be downloaded. (-8013)\n";
        let reason = explain(&trash::Error::Os {
            code: 1,
            description: finder.to_string(),
        });
        assert!(reason.starts_with("It's in iCloud Drive and not fully downloaded"));
        assert!(reason.contains("Download Now"));
        assert!(!reason.contains("AppleScript"));
    }

    #[test]
    fn keeps_only_finders_own_words() {
        let finder = "The AppleScript exited with error. stderr: 29:96: execution error: \
                      Finder got an error: Not authorized to send Apple events to Finder. (-1743)\n";
        assert_eq!(
            explain(&trash::Error::Unknown {
                description: finder.to_string()
            }),
            "Not authorized to send Apple events to Finder."
        );
    }

    #[test]
    fn passes_other_messages_through() {
        assert_eq!(
            explain_message("  Permission denied\n"),
            "Permission denied"
        );
    }
}
