//! The font families installed here, for Settings' font pickers:
//! CoreText's on macOS, GDI's on Windows and fontconfig's (`fc-list`) on
//! Linux.

/// The installed families, sorted and deduplicated, without hidden ones
/// (macOS's `.`-prefixed system faces, Windows' `@`-prefixed vertical
/// ones). Empty when they cannot be read.
pub fn installed_families() -> Vec<String> {
    tidy(platform_families())
}

/// The installed monospaced families, sorted and deduplicated, without
/// hidden ones. Empty when they cannot be read.
pub fn installed_monospaced_families() -> Vec<String> {
    tidy(platform_monospaced_families())
}

/// `names` sorted case-insensitively and deduplicated, blank and hidden
/// names dropped.
fn tidy(names: Vec<String>) -> Vec<String> {
    let mut names: Vec<String> = names
        .into_iter()
        .map(|n| n.trim().to_owned())
        .filter(|n| !n.is_empty() && !n.starts_with('.') && !n.starts_with('@'))
        .collect();
    names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    names.dedup();
    names
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_void};

    type CFIndex = isize;
    const UTF8: u32 = 0x0800_0100;
    const CF_NUMBER_SINT64_TYPE: CFIndex = 4;
    const CT_FONT_TRAIT_MONO_SPACE: i64 = 1 << 10;

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: *const c_void) -> CFIndex;
        fn CFArrayGetValueAtIndex(array: *const c_void, index: CFIndex) -> *const c_void;
        fn CFDictionaryGetValue(dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFNumberGetValue(number: *const c_void, the_type: CFIndex, value_ptr: *mut c_void) -> u8;
        fn CFStringGetLength(string: *const c_void) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
        fn CFStringGetCString(string: *const c_void, buffer: *mut c_char, size: CFIndex, encoding: u32) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        static kCTFontFamilyNameAttribute: *const c_void;
        static kCTFontTraitsAttribute: *const c_void;
        static kCTFontSymbolicTrait: *const c_void;
        fn CTFontManagerCopyAvailableFontFamilyNames() -> *const c_void;
        fn CTFontCollectionCreateFromAvailableFonts(options: *const c_void) -> *const c_void;
        fn CTFontCollectionCreateMatchingFontDescriptors(collection: *const c_void) -> *const c_void;
        fn CTFontDescriptorCopyAttribute(descriptor: *const c_void, attribute: *const c_void) -> *const c_void;
    }

    unsafe fn cf_string_to_string(s: *const c_void) -> Option<String> {
        if s.is_null() {
            return None;
        }
        unsafe {
            let size = CFStringGetMaximumSizeForEncoding(CFStringGetLength(s), UTF8) + 1;
            let mut buf = vec![0u8; size.max(1) as usize];
            if CFStringGetCString(s, buf.as_mut_ptr().cast(), size, UTF8) != 0 {
                let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
                return Some(String::from_utf8_lossy(&buf[..end]).into_owned());
            }
        }
        None
    }

    pub fn families() -> Vec<String> {
        let mut out = Vec::new();
        // SAFETY: CoreText returns a retained CFArray of CFStrings (or null),
        // released here once read; each string is read within its array's
        // lifetime into a buffer of the size CoreFoundation asks for.
        unsafe {
            let array = CTFontManagerCopyAvailableFontFamilyNames();
            if array.is_null() {
                return out;
            }
            for i in 0..CFArrayGetCount(array) {
                if let Some(name) = cf_string_to_string(CFArrayGetValueAtIndex(array, i)) {
                    out.push(name);
                }
            }
            CFRelease(array);
        }
        // macOS exposes its system monospaced face (`.SF NS Mono`) through
        // `NSFont.monospacedSystemFont(ofSize:weight:)` rather than as a
        // public family name; surface it as "SF Mono" for the font picker.
        out.push("SF Mono".to_owned());
        out
    }

    pub fn monospaced_families() -> Vec<String> {
        let mut out = Vec::new();
        // SAFETY: CoreText returns retained collection/array/attributes that
        // are released before returning; dictionary values are borrowed for
        // the lifetime of the traits dictionary.
        unsafe {
            let collection = CTFontCollectionCreateFromAvailableFonts(std::ptr::null());
            if collection.is_null() {
                return out;
            }
            let descriptors = CTFontCollectionCreateMatchingFontDescriptors(collection);
            if !descriptors.is_null() {
                for i in 0..CFArrayGetCount(descriptors) {
                    let desc = CFArrayGetValueAtIndex(descriptors, i);
                    if desc.is_null() {
                        continue;
                    }
                    let traits = CTFontDescriptorCopyAttribute(desc, kCTFontTraitsAttribute);
                    if traits.is_null() {
                        continue;
                    }
                    let symbolic_num = CFDictionaryGetValue(traits, kCTFontSymbolicTrait);
                    let mut symbolic: i64 = 0;
                    let is_mono = !symbolic_num.is_null()
                        && CFNumberGetValue(symbolic_num, CF_NUMBER_SINT64_TYPE, (&mut symbolic as *mut i64).cast()) != 0
                        && (symbolic & CT_FONT_TRAIT_MONO_SPACE) != 0;
                    CFRelease(traits);
                    if !is_mono {
                        continue;
                    }
                    let family = CTFontDescriptorCopyAttribute(desc, kCTFontFamilyNameAttribute);
                    if !family.is_null() {
                        if let Some(name) = cf_string_to_string(family) {
                            out.push(name);
                        }
                        CFRelease(family);
                    }
                }
                CFRelease(descriptors);
            }
            CFRelease(collection);
        }
        // CoreText omits macOS's built-in `.SF NS Mono` from available font
        // collections; expose it as "SF Mono" (resolved via `monospace` /
        // `NSFont.monospacedSystemFont`) and let `tidy` deduplicate if Xcode's
        // SF Mono is also installed.
        out.push("SF Mono".to_owned());
        out
    }
}

#[cfg(target_os = "macos")]
fn platform_families() -> Vec<String> {
    macos::families()
}

#[cfg(target_os = "macos")]
fn platform_monospaced_families() -> Vec<String> {
    macos::monospaced_families()
}

#[cfg(windows)]
fn enum_windows_families(monospaced_only: bool) -> Vec<String> {
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Graphics::Gdi::{DEFAULT_CHARSET, EnumFontFamiliesExW, FIXED_PITCH, GetDC, LOGFONTW, ReleaseDC, TEXTMETRICW};

    struct State {
        names: Vec<String>,
        monospaced_only: bool,
    }

    unsafe extern "system" fn each(font: *const LOGFONTW, _: *const TEXTMETRICW, _: u32, lparam: LPARAM) -> i32 {
        // SAFETY: GDI passes a valid LOGFONTW; `state` is the State below,
        // alive for the whole enumeration.
        unsafe {
            let state = &mut *(lparam as *mut State);
            if state.monospaced_only && ((*font).lfPitchAndFamily & 0x03) != FIXED_PITCH as u8 {
                return 1;
            }
            let face = &(*font).lfFaceName;
            let len = face.iter().position(|&c| c == 0).unwrap_or(face.len());
            state.names.push(String::from_utf16_lossy(&face[..len]));
        }
        1
    }

    let mut state = State { names: Vec::new(), monospaced_only };
    // SAFETY: the screen DC is released after use; a zeroed LOGFONTW with
    // DEFAULT_CHARSET and no face name enumerates every family; the
    // callback only writes into `state`, which outlives the call.
    unsafe {
        let dc = GetDC(std::ptr::null_mut());
        if dc.is_null() {
            return state.names;
        }
        let mut font: LOGFONTW = std::mem::zeroed();
        font.lfCharSet = DEFAULT_CHARSET as _;
        EnumFontFamiliesExW(dc, &font, Some(each), &mut state as *mut State as LPARAM, 0);
        ReleaseDC(std::ptr::null_mut(), dc);
    }
    state.names
}

#[cfg(windows)]
fn platform_families() -> Vec<String> {
    enum_windows_families(false)
}

#[cfg(windows)]
fn platform_monospaced_families() -> Vec<String> {
    enum_windows_families(true)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_families() -> Vec<String> {
    let Ok(out) = std::process::Command::new("fc-list").args([":", "family"]).output() else {
        return Vec::new();
    };
    fc_list_names(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_monospaced_families() -> Vec<String> {
    let Ok(out) = std::process::Command::new("fc-list").args([":", "family", "spacing"]).output() else {
        return Vec::new();
    };
    fc_list_monospaced(&String::from_utf8_lossy(&out.stdout))
}

/// The family names of `fc-list : family` output: one font per line, its
/// family names (localized ones too) separated by commas, `-` and `,`
/// escaped with a backslash.
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn fc_list_names(output: &str) -> Vec<String> {
    let mut names = Vec::new();
    for line in output.lines() {
        let mut name = String::new();
        let mut chars = line.chars();
        while let Some(c) = chars.next() {
            match c {
                '\\' => name.extend(chars.next()),
                ',' => names.push(std::mem::take(&mut name)),
                c => name.push(c),
            }
        }
        names.push(name);
    }
    names
}

/// The monospaced families of `fc-list : family spacing` output: lines with
/// `spacing` >= 90 (`FC_DUAL` 90, `FC_MONO` 100, `FC_CHARCELL` 110).
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))]
fn fc_list_monospaced(output: &str) -> Vec<String> {
    let mut mono_lines = String::new();
    for line in output.lines() {
        let Some((families, spacing)) = line.rsplit_once(":spacing=") else {
            continue;
        };
        let is_mono = spacing.split(',').any(|v| v.trim().parse::<u32>().is_ok_and(|n| n >= 90));
        if is_mono {
            mono_lines.push_str(families);
            mono_lines.push('\n');
        }
    }
    fc_list_names(&mono_lines)
}

#[cfg(not(any(unix, windows)))]
fn platform_families() -> Vec<String> {
    Vec::new()
}

#[cfg(not(any(unix, windows)))]
fn platform_monospaced_families() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tidy_sorts_dedupes_and_drops_hidden() {
        let names = ["Menlo", ".SF NS", "", "PingFang SC", "menlo", "@MS Gothic", "Menlo", " Hiragino Sans "];
        assert_eq!(tidy(names.map(String::from).to_vec()), ["Hiragino Sans", "Menlo", "menlo", "PingFang SC"]);
    }

    #[test]
    fn fc_list_splits_names_and_unescapes() {
        let out = "DejaVu Sans,DejaVu Sans Light\nNoto Sans CJK SC,Noto Sans CJK SC Regular\nFoo\\-Bar\n";
        assert_eq!(
            tidy(fc_list_names(out)),
            ["DejaVu Sans", "DejaVu Sans Light", "Foo-Bar", "Noto Sans CJK SC", "Noto Sans CJK SC Regular"]
        );
    }

    #[test]
    fn fc_list_monospaced_keeps_dual_mono_and_charcell() {
        let out = "\
DejaVu Sans
DejaVu Sans Mono:spacing=100
Iosevka Term:spacing=90
Terminus:spacing=110
Helvetica:spacing=0
JetBrains Mono,JetBrains Mono NL:spacing=100
";
        assert_eq!(
            tidy(fc_list_monospaced(out)),
            ["DejaVu Sans Mono", "Iosevka Term", "JetBrains Mono", "JetBrains Mono NL", "Terminus"]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_enumerates_monospaced_families() {
        let mono = installed_monospaced_families();
        assert!(mono.iter().any(|f| f == "Menlo"), "expected Menlo in {mono:?}");
        assert!(mono.iter().any(|f| f == "SF Mono"), "expected SF Mono in {mono:?}");
        assert!(!mono.iter().any(|f| f == "Helvetica"), "Helvetica is not monospaced: {mono:?}");
    }
}
