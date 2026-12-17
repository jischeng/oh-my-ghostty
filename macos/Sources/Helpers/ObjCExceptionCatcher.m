#import "ObjCExceptionCatcher.h"

#import <AppKit/AppKit.h>

static NSError *GhosttyErrorFromException(NSException *exception, NSInteger code) {
    NSString *reason = exception.reason ?: @"Unknown Objective-C exception";
    return [NSError errorWithDomain:@"Ghostty.ObjCException"
                               code:code
                           userInfo:@{
                               NSLocalizedDescriptionKey: reason,
                               @"exception_name": exception.name,
                           }];
}

BOOL GhosttyAddTabbedWindowSafely(
    id parent,
    id child,
    NSInteger ordered,
    NSError * _Nullable * _Nullable error
) {
    // AppKit occasionally throws NSException while adding tabbed windows,
    // in particular when creating tabs from the tab overview page since some
    // macOS update recently in 2025/2026 (unclear).
    //
    // We must catch it in Objective-C; letting this cross into Swift is unsafe.
    @try {
        [((NSWindow *)parent) addTabbedWindow:(NSWindow *)child ordered:(NSWindowOrderingMode)ordered];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 1);
        }

        return NO;
    }
}

BOOL GhosttyInsertTabbedWindowSafely(
    id tabGroup,
    id window,
    NSInteger index,
    NSError * _Nullable * _Nullable error
) {
    // insertWindow:atIndex: reselects through NSWindowStackController. In a
    // native fullscreen stack whose selection has not finished its fullscreen
    // handoff, AppKit raises "windowToTakeFrom should be in FS".
    @try {
        [((NSWindowTabGroup *)tabGroup) insertWindow:(NSWindow *)window atIndex:index];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 6);
        }

        return NO;
    }
}

BOOL GhosttySelectTabbedWindowSafely(
    id tabGroup,
    id window,
    NSError * _Nullable * _Nullable error
) {
    // Same NSWindowStackController fullscreen swap path as insertWindow.
    @try {
        ((NSWindowTabGroup *)tabGroup).selectedWindow = (NSWindow *)window;
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 7);
        }

        return NO;
    }
}

BOOL GhosttyShowWindowSafely(
    id controller,
    id _Nullable sender,
    NSError * _Nullable * _Nullable error
) {
    // Selecting a newly added tab can throw from NSWindowStackController when
    // the tab group contains windows in inconsistent native fullscreen states.
    // Catch the exception here so the AppKit assertion doesn't abort the app.
    @try {
        [((NSWindowController *)controller) showWindow:sender];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 2);
        }

        return NO;
    }
}

BOOL GhosttyMakeKeyAndOrderFrontSafely(
    id window,
    id _Nullable sender,
    NSError * _Nullable * _Nullable error
) {
    @try {
        [((NSWindow *)window) makeKeyAndOrderFront:sender];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 5);
        }

        return NO;
    }
}

BOOL GhosttyUndoSafely(
    id undoManager,
    NSError * _Nullable * _Nullable error
) {
    @try {
        [((NSUndoManager *)undoManager) undo];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 3);
        }

        return NO;
    }
}

BOOL GhosttyRedoSafely(
    id undoManager,
    NSError * _Nullable * _Nullable error
) {
    @try {
        [((NSUndoManager *)undoManager) redo];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = GhosttyErrorFromException(exception, 4);
        }

        return NO;
    }
}
