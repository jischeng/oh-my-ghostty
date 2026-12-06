import AppKit
import Foundation
import UserNotifications

enum OMGSystemNotifications {
    enum TestDeliveryResult: Equatable {
        case sent
        case denied
        case failed(String)
    }

    static let appLevelKey = "omgAppLevel"
    static let authorizationOptions: UNAuthorizationOptions = [.alert, .sound, .badge]

    static func presentationOptions(shouldPresent: Bool) -> UNNotificationPresentationOptions {
        shouldPresent ? [.banner, .list, .sound] : []
    }

    static func isAppLevelNotification(_ userInfo: [AnyHashable: Any]) -> Bool {
        userInfo[appLevelKey] as? Bool == true
    }

    static func authorizationStatus() async -> UNAuthorizationStatus {
        guard !OMGApplicationEnvironment.isRunningTests else { return .notDetermined }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return settings.authorizationStatus
    }

    static func ensureAuthorized() async -> Bool {
        guard !OMGApplicationEnvironment.isRunningTests else { return false }
        let center = UNUserNotificationCenter.current()
        let current = await center.notificationSettings().authorizationStatus
        switch current {
        case .authorized, .provisional:
            return true
        case .denied:
            return false
        case .notDetermined:
            do {
                return try await center.requestAuthorization(options: authorizationOptions)
            } catch {
                Ghostty.logger.error("Error while requesting notification authorization: \(error, privacy: .public)")
                return false
            }
        @unknown default:
            return false
        }
    }

    @MainActor
    static func openSystemNotificationSettings() {
        let urls = [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ]
        for raw in urls {
            if let url = URL(string: raw), NSWorkspace.shared.open(url) {
                return
            }
        }
    }

    static func sendTestNotification(
        title: String,
        body: String,
        playSound: Bool
    ) async -> TestDeliveryResult {
        guard await ensureAuthorized() else { return .denied }

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = playSound ? .default : nil
        content.categoryIdentifier = Ghostty.userNotificationCategory
        content.userInfo = [appLevelKey: true]

        let request = UNNotificationRequest(
            identifier: "omg-test-\(UUID().uuidString)",
            content: content,
            trigger: nil
        )
        do {
            try await UNUserNotificationCenter.current().add(request)
            return .sent
        } catch {
            Ghostty.logger.error("Error scheduling test notification: \(error, privacy: .public)")
            return .failed(error.localizedDescription)
        }
    }
}
