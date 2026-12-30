//! macOS auxiliary window configuration for secondary utility windows (such as
//! Settings). Prevents macOS WindowServer from spawning a new Full Screen Space
//! or auto-tabbing a secondary window when the main window is in macOS Full
//! Screen, while allowing it to float cleanly over the active Full Screen Space
//! without bleeding onto other Spaces.

/// Bitmask constants from AppKit's `NSWindowCollectionBehavior` (`NSWindow.h`).
const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
const FULL_SCREEN_PRIMARY: usize = 1 << 7;
const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
const FULL_SCREEN_NONE: usize = 1 << 9;
const FULL_SCREEN_ALLOWS_TILING: usize = 1 << 11;
const FULL_SCREEN_DISALLOWS_TILING: usize = 1 << 12;

/// Strips `FullScreenPrimary`, `FullScreenNone`, `CanJoinAllSpaces`, and
/// `FullScreenAllowsTiling`, then applies
/// `MoveToActiveSpace | FullScreenAuxiliary | FullScreenDisallowsTiling`.
///
/// Mutually exclusive AppKit pairs are always cleared before setting their
/// replacements so `-[NSWindow setCollectionBehavior:]` never raises
/// `NSInternalInconsistencyException`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn auxiliary_collection_behavior(current: usize) -> usize {
    let cleared = current
        & !(CAN_JOIN_ALL_SPACES
            | FULL_SCREEN_PRIMARY
            | FULL_SCREEN_NONE
            | FULL_SCREEN_ALLOWS_TILING);
    cleared | MOVE_TO_ACTIVE_SPACE | FULL_SCREEN_AUXILIARY | FULL_SCREEN_DISALLOWS_TILING
}

/// Matches a secondary window's title against a base prefix such as
/// `"Settings"` (matches `"Settings"` or `"Settings - <Page>"`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn title_matches(actual: &str, prefix: &str) -> bool {
    !prefix.is_empty()
        && (actual == prefix
            || actual
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with(" - ")))
}

#[cfg(target_os = "macos")]
pub fn configure_auxiliary(title_prefix: &str) -> bool {
    use std::ffi::{CStr, c_char, c_schar, c_void};

    type Id = *mut c_void;
    const NS_WINDOW_ZOOM_BUTTON: usize = 2;
    const NS_WINDOW_TABBING_MODE_DISALLOWED: isize = 2;
    const NS_WINDOW_STYLE_MASK_FULL_SCREEN: usize = 1 << 14;

    #[link(name = "objc")]
    unsafe extern "C" {
        fn sel_registerName(name: *const c_char) -> Id;
        fn objc_msgSend();
    }

    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {
        static NSApp: Id;
    }

    if title_prefix.is_empty() {
        return false;
    }

    unsafe {
        // Never initialize AppKit in a headless process where NSApp is nil.
        let app = NSApp;
        if app.is_null() {
            return false;
        }
        let sel = |name: &[u8]| sel_registerName(name.as_ptr().cast::<c_char>());
        let send0: unsafe extern "C" fn(Id, Id) -> Id =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_usize: unsafe extern "C" fn(Id, Id) -> usize =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_cstr: unsafe extern "C" fn(Id, Id) -> *const c_char =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_at: unsafe extern "C" fn(Id, Id, usize) -> Id =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_set_usize: unsafe extern "C" fn(Id, Id, usize) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_set_isize: unsafe extern "C" fn(Id, Id, isize) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());
        let send_set_bool: unsafe extern "C" fn(Id, Id, c_schar) =
            std::mem::transmute(objc_msgSend as unsafe extern "C" fn());

        let windows = send0(app, sel(b"windows\0"));
        if windows.is_null() {
            return false;
        }
        let count = send_usize(windows, sel(b"count\0"));
        let sel_object_at = sel(b"objectAtIndex:\0");
        let sel_title = sel(b"title\0");
        let sel_utf8 = sel(b"UTF8String\0");
        let sel_style_mask = sel(b"styleMask\0");
        let sel_collection = sel(b"collectionBehavior\0");
        let sel_set_collection = sel(b"setCollectionBehavior:\0");
        let sel_set_tabbing = sel(b"setTabbingMode:\0");
        let sel_std_button = sel(b"standardWindowButton:\0");
        let sel_set_enabled = sel(b"setEnabled:\0");

        let mut configured = false;
        for i in 0..count {
            let win = send_at(windows, sel_object_at, i);
            if win.is_null() {
                continue;
            }
            let title_ns = send0(win, sel_title);
            if title_ns.is_null() {
                continue;
            }
            let title_ptr = send_cstr(title_ns, sel_utf8);
            if title_ptr.is_null() {
                continue;
            }
            let Ok(title) = CStr::from_ptr(title_ptr).to_str() else {
                continue;
            };
            if !title_matches(title, title_prefix) {
                continue;
            }
            let style = send_usize(win, sel_style_mask);
            if (style & NS_WINDOW_STYLE_MASK_FULL_SCREEN) != 0 {
                continue;
            }
            let current = send_usize(win, sel_collection);
            let next = auxiliary_collection_behavior(current);
            if next != current {
                send_set_usize(win, sel_set_collection, next);
            }
            send_set_isize(win, sel_set_tabbing, NS_WINDOW_TABBING_MODE_DISALLOWED);
            let zoom = send_at(win, sel_std_button, NS_WINDOW_ZOOM_BUTTON);
            if !zoom.is_null() {
                send_set_bool(zoom, sel_set_enabled, 0);
            }
            configured = true;
        }
        configured
    }
}

#[cfg(not(target_os = "macos"))]
pub fn configure_auxiliary(_title_prefix: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auxiliary_behavior_clears_conflicting_fullscreen_and_space_flags() {
        let initial = CAN_JOIN_ALL_SPACES
            | FULL_SCREEN_PRIMARY
            | FULL_SCREEN_NONE
            | FULL_SCREEN_ALLOWS_TILING
            | (1 << 2); // Managed
        let next = auxiliary_collection_behavior(initial);
        assert_eq!(next & CAN_JOIN_ALL_SPACES, 0);
        assert_eq!(next & FULL_SCREEN_PRIMARY, 0);
        assert_eq!(next & FULL_SCREEN_NONE, 0);
        assert_eq!(next & FULL_SCREEN_ALLOWS_TILING, 0);
        assert_ne!(next & MOVE_TO_ACTIVE_SPACE, 0);
        assert_ne!(next & FULL_SCREEN_AUXILIARY, 0);
        assert_ne!(next & FULL_SCREEN_DISALLOWS_TILING, 0);
        // Unrelated flags (e.g. Managed) stay intact.
        assert_ne!(next & (1 << 2), 0);
    }

    #[test]
    fn title_matching_scopes_to_exact_or_prefixed_settings_windows() {
        assert!(title_matches("Settings", "Settings"));
        assert!(title_matches("Settings - General", "Settings"));
        assert!(title_matches("Settings - Remote Hosts", "Settings"));
        assert!(!title_matches("SettingsWindow", "Settings"));
        assert!(!title_matches("OMG", "Settings"));
        assert!(!title_matches("My Settings - General", "Settings"));
        assert!(!title_matches("Settings", ""));
    }
}
