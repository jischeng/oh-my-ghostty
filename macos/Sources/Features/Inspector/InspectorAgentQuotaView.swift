import SwiftUI

/// Displays on-demand subscription quota inside the Inspector Info pane for the
/// currently active Agent (Codex, Claude, or Antigravity), both local and SSH.
struct InspectorAgentQuotaView: View {
    let agent: InspectorInfoAgent
    let strings: InfoStrings
    @ObservedObject private var store = AgentQuotaStore.shared
    @ObservedObject private var settings = OhMyGhosttySettings.shared
    @State private var claudeInstallError: String?
    @State private var installingClaudeStatusLine = false
    @State private var showingResetConfirmation = false
    @State private var resetFeedback: String?

    private var report: AgentQuotaReport {
        store.report(for: agent.agent, remoteHost: agent.remoteHost)
    }

    private var isRefreshing: Bool {
        store.isRefreshing(agent.agent, remoteHost: agent.remoteHost)
    }

    var body: some View {
        if AgentQuotaStore.supports(agent.agent) {
            VStack(alignment: .leading, spacing: 8) {
                headerRow
                contentBody
            }
            .padding(.horizontal, InspectorContentMetrics.leadingInset)
            .padding(.top, 12)
            .padding(.bottom, 4)
            .onAppear {
                claudeInstallError = nil
                resetFeedback = nil
                store.inspectIfNeeded(
                    for: agent.agent,
                    sessionPath: agent.sessionPath,
                    conversationID: agent.conversationID,
                    remoteHost: agent.remoteHost
                )
            }
            .onChange(of: agent) { next in
                claudeInstallError = nil
                resetFeedback = nil
                store.inspectIfNeeded(
                    for: next.agent,
                    sessionPath: next.sessionPath,
                    conversationID: next.conversationID,
                    remoteHost: next.remoteHost
                )
            }
            .onChange(of: settings.antigravityManualQuota) { _ in
                store.inspectIfNeeded(
                    for: agent.agent,
                    sessionPath: agent.sessionPath,
                    conversationID: agent.conversationID,
                    remoteHost: agent.remoteHost
                )
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                guard NSApplication.shared.keyWindow != nil else { return }
                store.inspectIfNeeded(
                    for: agent.agent,
                    sessionPath: agent.sessionPath,
                    conversationID: agent.conversationID,
                    remoteHost: agent.remoteHost
                )
            }
            .task(id: agent) {
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(60))
                    guard !Task.isCancelled else { break }
                    guard NSApplication.shared.isActive, NSApplication.shared.keyWindow != nil else {
                        continue
                    }
                    store.inspectIfNeeded(
                        for: agent.agent,
                        sessionPath: agent.sessionPath,
                        conversationID: agent.conversationID,
                        remoteHost: agent.remoteHost
                    )
                }
            }
            .alert(strings.quotaResetConfirmTitle, isPresented: $showingResetConfirmation) {
                Button(strings.cancel, role: .cancel) {}
                Button(strings.quotaResetConfirmAction) {
                    Task { await performCodexReset() }
                }
            } message: {
                Text(strings.quotaResetConfirmMessage(available: report.resetCreditsCount ?? 0))
            }
        }
    }

    private var headerRow: some View {
        HStack(spacing: 6) {
            Text(strings.quotaTitle)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)

            Spacer(minLength: 4)

            if isRefreshing {
                ProgressView()
                    .controlSize(.mini)
                    .scaleEffect(0.75)
                    .frame(width: 16, height: 16)
            } else if showRefreshButton {
                Button {
                    claudeInstallError = nil
                    store.refreshManually(
                        for: agent.agent,
                        sessionPath: agent.sessionPath,
                        conversationID: agent.conversationID,
                        remoteHost: agent.remoteHost
                    )
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(.secondary)
                        .frame(width: 18, height: 18)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(refreshHelpText)
                .accessibilityLabel(strings.quotaRefreshHelp)
            }
        }
    }

    private var refreshHelpText: String {
        guard let readAt = report.readAt else { return strings.quotaRefreshHelp }
        return "\(strings.quotaRefreshHelp) (\(Self.timeFormatter.string(from: readAt)))"
    }

    private var showRefreshButton: Bool {
        switch report.availability {
        case .available, .unavailable:
            return true
        case .awaitingManualTrigger, .claudeStatusLineNotEnabled:
            return false
        }
    }

    @ViewBuilder
    private var contentBody: some View {
        switch report.availability {
        case .available:
            availableBody
        case .awaitingManualTrigger:
            manualTriggerBody
        case .claudeStatusLineNotEnabled:
            claudeOptInBody
        case .unavailable(let reason):
            unavailableBody(reason)
        }
    }

    private var availableBody: some View {
        VStack(alignment: .leading, spacing: 11) {
            if hasAccountRow {
                accountRow
            }
            ForEach(report.windows) { window in
                windowRow(window)
            }
            if let credits = report.credits {
                creditsRow(credits)
            }
            if let resetCount = report.resetCreditsCount, resetCount > 0 {
                resetCardsRow(resetCount)
            }
        }
    }

    private var hasAccountRow: Bool {
        let hasAccount = report.accountLabel?.isEmpty == false
        let hasPlan = report.planLabel?.isEmpty == false
        return hasAccount || hasPlan
    }

    private var accountRow: some View {
        HStack(alignment: .center, spacing: 6) {
            if let account = report.accountLabel, !account.isEmpty {
                Text(account)
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            if let plan = report.planLabel, !plan.isEmpty {
                Text(plan)
                    .font(.system(size: 9.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Color.primary.opacity(0.06), in: Capsule())
                    .fixedSize()
            }
        }
    }

    private func resetCardsRow(_ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(strings.quotaResetCards)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.secondary)

                Text("\(count)")
                    .font(.system(size: 11, weight: .medium).monospacedDigit())
                    .foregroundStyle(.primary)

                Spacer(minLength: 4)

                if store.isConsumingCodexReset(remoteHost: agent.remoteHost) {
                    ProgressView()
                        .controlSize(.mini)
                        .scaleEffect(0.72)
                        .frame(width: 16, height: 14)
                } else {
                    Button {
                        resetFeedback = nil
                        showingResetConfirmation = true
                    } label: {
                        Text(strings.quotaUseResetCard)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(Color.accentColor)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.top, 2)

            if let resetFeedback {
                Text(resetFeedback)
                    .font(.system(size: 10))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func performCodexReset() async {
        let result = await store.consumeCodexResetCredit(remoteHost: agent.remoteHost)
        switch result {
        case .success(.reset):
            resetFeedback = strings.quotaResetSucceeded
        case .success(.nothingToReset):
            resetFeedback = strings.quotaResetNothingToReset
        case .success(.noCredit):
            resetFeedback = strings.quotaResetNoCredit
        case .success(.alreadyRedeemed):
            resetFeedback = strings.quotaResetAlreadyRedeemed
        case .failure(let error):
            resetFeedback = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func windowRow(_ window: AgentQuotaWindow) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(window.label)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                if let remaining = window.remainingPercent, window.isEnabled {
                    HStack(spacing: 4) {
                        Text(strings.quotaRemaining(AgentQuotaFormat.percent(remaining)))
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(.primary)
                        if let resetAt = window.resetsAt,
                           let countdown = AgentQuotaFormat.resetCountdown(to: resetAt, now: Date()) {
                            Text("· \(countdown)")
                                .font(.system(size: 10).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .lineLimit(1)
                } else {
                    Text(strings.quotaDisabledWindow)
                        .font(.system(size: 10))
                        .foregroundStyle(.tertiary)
                }
            }

            QuotaProgressBar(
                remainingPercent: window.isEnabled ? window.remainingPercent : nil,
                tone: window.tone
            )
        }
    }

    private func creditsRow(_ credits: AgentQuotaCredits) -> some View {
        HStack(spacing: 6) {
            Text(credits.label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.secondary)
            Spacer(minLength: 4)
            Text(credits.value)
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(.primary)
        }
        .lineLimit(1)
    }

    private var manualTriggerBody: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                store.refreshManually(
                    for: agent.agent,
                    sessionPath: agent.sessionPath,
                    conversationID: agent.conversationID,
                    remoteHost: agent.remoteHost
                )
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "gauge.with.dots.needle.33percent")
                        .font(.system(size: 11, weight: .medium))
                    Text(isRefreshing ? strings.quotaLoading : strings.quotaCheckAction)
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Color.accentColor.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(isRefreshing)

            Text(strings.quotaAntigravityHint)
                .font(.system(size: 10))
                .foregroundStyle(.tertiary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var claudeOptInBody: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                Task { await installClaudeStatusLine() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "gauge.with.dots.needle.33percent")
                        .font(.system(size: 11, weight: .medium))
                    Text(installingClaudeStatusLine ? strings.quotaLoading : strings.quotaEnableClaudeAction)
                        .font(.system(size: 11, weight: .medium))
                }
                .foregroundStyle(Color.accentColor)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Color.accentColor.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(installingClaudeStatusLine)

            Text(claudeInstallError ?? strings.quotaEnableClaudeHint)
                .font(.system(size: 10))
                .foregroundStyle(claudeInstallError == nil ? .tertiary : .secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func installClaudeStatusLine() async {
        guard !installingClaudeStatusLine else { return }
        installingClaudeStatusLine = true
        claudeInstallError = nil
        defer { installingClaudeStatusLine = false }
        do {
            if let remoteHost = agent.remoteHost {
                try await AgentQuotaRemote.installClaudeStatusLine(remoteHost: remoteHost)
            } else {
                try AgentQuotaClaudeStatusLine.install()
            }
            store.reloadClaudeState(remoteHost: agent.remoteHost)
        } catch {
            claudeInstallError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    @ViewBuilder
    private func unavailableBody(_ reason: String) -> some View {
        if isRefreshing {
            Text(strings.quotaLoading)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
        } else if !reason.isEmpty {
            Text(reason)
                .font(.system(size: 11))
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private static let timeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "HH:mm"
        return formatter
    }()
}

private struct QuotaProgressBar: View {
    let remainingPercent: Double?
    let tone: AgentQuotaTone

    private var fraction: Double {
        guard let remainingPercent else { return 0 }
        return min(1, max(0, remainingPercent / 100))
    }

    private var fillColor: Color {
        switch tone {
        case .healthy: Color(nsColor: .systemGreen)
        case .warning: Color(nsColor: .systemOrange)
        case .danger: Color(nsColor: .systemRed)
        case .neutral: Color.secondary.opacity(0.45)
        }
    }

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(Color.primary.opacity(0.10))
                if remainingPercent != nil, fraction > 0 {
                    Capsule()
                        .fill(fillColor)
                        .frame(width: max(4, proxy.size.width * fraction))
                }
            }
        }
        .frame(height: 5)
    }
}
