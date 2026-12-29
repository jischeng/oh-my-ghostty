import SwiftUI
import TermioShared
import UIKit

/// A fixed trailing slot keeps the title width stable as a session changes state.
/// The glyph is a second channel for people who cannot distinguish the tints.
private struct SessionStateMark: View {
    let status: SessionStatus

    @ViewBuilder private var symbol: some View {
        switch status {
        case .needsAttention: Image(systemName: "hand.raised.fill").foregroundStyle(.orange)
        case .error: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
        case .done: Image(systemName: "checkmark").foregroundStyle(.green)
        case .working: WorkingIndicator(tint: Color(uiColor: ThemeChrome.listDetail))
        case .idle: Color.clear
        }
    }

    var body: some View {
        symbol
            .font(.system(size: 13, weight: .semibold))
            .frame(width: 16, height: 16)
            .accessibilityHidden(true)
    }
}

private extension SessionStatus {
    var spokenState: String {
        switch self {
        case .idle: localized("Idle")
        case .working: localized("Working")
        case .done: localized("Done")
        case .error: localized("Error")
        case .needsAttention: localized("Needs You")
        }
    }
}

// Pieces shared by the home session lists: the session row, the zero state,
// swipe-editing lifecycle hooks, and the floating glass chrome they draw.

/// Adopted by every `UITableView`-backed home list controller so `RootContainerViewController`
/// can repaint selection state and end active swipe-to-close editing before sliding a full-screen
/// terminal overlay above `homeTabs` (where `viewWillAppear` / `viewWillDisappear` do not fire).
@MainActor
protocol HomeSessionListController: AnyObject {
    func refresh()
    func endSwipeEditingIfNeeded()
}

// MARK: - Session row

/// The leading mark identifies the agent. The right edge always carries status.
/// Live activity and the optional project name sit below the title.
///
/// Each row draws its own slice of the group's card, so `isFirst` / `isLast`
/// say which corners round and where the hairline stops.
struct SessionRow: View {
    let session: MockSession
    let isCurrent: Bool
    var showsProject = false
    var isTreeChild = false
    var isLastTreeChild = false
    var isFirst = false
    var isLast = false

    private static let treeIndent: CGFloat = ListCard.tileSize + 4

    var body: some View {
        HStack(alignment: .center, spacing: ListCard.tileSpacing) {
            if isTreeChild {
                Color.clear
                    .frame(width: Self.treeIndent - ListCard.tileSpacing, height: 1)
            }
            OMGAgentMark(
                agent: session.agent.id,
                icon: session.agent.iconRef,
                remoteHost: session.remoteHost
            )
                .frame(width: ListCard.tileSize, height: ListCard.tileSize)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.title)
                    .font(.body)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(Color(uiColor: ThemeChrome.listDetail))
                        .lineLimit(session.status == .needsAttention || session.status == .error ? 2 : 1)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 4)
            SessionStateMark(status: session.status)
            ListChevron()
        }
        .listCard(
            isFirst: isFirst,
            isLast: isLast,
            isHighlighted: isCurrent,
            separatorLeadingInset: isTreeChild ? ListCard.separatorInset + Self.treeIndent : ListCard.separatorInset
        )
        .overlay(alignment: .leading) {
            if isTreeChild {
                TreeBranchConnector(continuesDown: !isLastTreeChild)
                    .padding(.leading, ListCard.horizontalPadding)
                    .allowsHitTesting(false)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("session.\(session.omgAccessibilityID)")
        .accessibilityLabel([session.agent.name, session.title, subtitle].filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityValue(session.status.spokenState)
        .accessibilityAddTraits(isCurrent ? [.isButton, .isSelected] : .isButton)
    }

    private var subtitle: String {
        var parts: [String] = []
        var detail = session.subtitle
        if session.isPaused {
            parts.append(localized("Paused"))
            if detail.hasPrefix("Paused · ") { detail.removeFirst("Paused · ".count) }
        } else if session.isBackground {
            parts.append(localized("Background"))
        }
        if showsProject, !session.project.isEmpty { parts.append(session.project) }
        if let remoteHost = session.remoteHost, !remoteHost.isEmpty,
           !detail.hasPrefix("SSH · ") {
            parts.append("SSH · \(remoteHost)")
        }
        // The worktree's branch, verbatim like the Mac sidebar's label — only
        // set for sessions living off the main checkout, so plain rows don't
        // repeat the project branch.
        if let branch = session.worktreeBranch { parts.append(branch) }
        if !detail.isEmpty { parts.append(detail) }
        return parts.joined(separator: " · ")
    }
}

/// Draws the vertical and elbow tree guide line under a parent `ProjectRow`'s
/// 32pt `ListTile` folder icon, connecting each expanded child `SessionRow`.
private struct TreeBranchConnector: View {
    let continuesDown: Bool

    var body: some View {
        Canvas { context, size in
            let x = ListCard.tileSize / 2
            let midY = size.height / 2
            let armEnd = ListCard.tileSize - 2
            let cornerRadius: CGFloat = 6

            var path = Path()
            if continuesDown {
                path.move(to: CGPoint(x: x, y: 0))
                path.addLine(to: CGPoint(x: x, y: size.height))
                path.move(to: CGPoint(x: x, y: midY))
                path.addLine(to: CGPoint(x: armEnd, y: midY))
            } else {
                path.move(to: CGPoint(x: x, y: 0))
                path.addLine(to: CGPoint(x: x, y: max(0, midY - cornerRadius)))
                path.addQuadCurve(
                    to: CGPoint(x: x + cornerRadius, y: midY),
                    control: CGPoint(x: x, y: midY)
                )
                path.addLine(to: CGPoint(x: armEnd, y: midY))
            }
            context.stroke(
                path,
                with: .color(Color(uiColor: .tertiaryLabel).opacity(0.65)),
                style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round)
            )
        }
        .frame(width: ListCard.tileSize)
    }
}

// MARK: - Project row (shared by Projects and Agent tabs)

/// One project folder row: folder glyph, the project name
/// over its git branch, the aggregated status indicator, and a disclosure
/// chevron that points down (`⌄`) when its drawer of sessions is expanded.
struct ProjectRow: View {
    let project: MockProject
    var isExpanded = false
    var isFirst = false
    var isLast = false
    var accessibilityID: String? = nil

    var body: some View {
        HStack(alignment: .center, spacing: ListCard.tileSpacing) {
            ListTile {
                if MobileSessionIcon.isRemoteSSHProject(
                    deviceAlias: project.deviceAlias,
                    sessionRemoteHosts: project.sessions.map(\.remoteHost)
                ) {
                    Image(systemName: "cloud.fill")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(Color.primary.opacity(0.85))
                } else if let folder = HugeIcon.folder.solidImage(boxSize: 18) {
                    Image(uiImage: folder)
                        .renderingMode(.template)
                        .foregroundStyle(Color.primary.opacity(0.85))
                }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(project.kind == "chats" ? localized("Agent") : project.name)
                    .font(.body)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if let branch = project.branch, !branch.isEmpty {
                    Text(branch)
                        .font(.footnote)
                        .foregroundStyle(Color(uiColor: ThemeChrome.listDetail))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 4)
            summary
                .fixedSize()
            ListChevron(isExpanded: isExpanded)
        }
        .listCard(isFirst: isFirst, isLast: isLast)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier(accessibilityID ?? "project.\(project.path.isEmpty ? project.stableKey : project.path)")
    }

    private var summary: some View {
        let attention = project.sessions.count { $0.status == .needsAttention }
        let errors = project.sessions.count { $0.status == .error }
        let working = project.sessions.count { $0.status == .working }
        let done = project.sessions.count { $0.status == .done }
        let state: SessionStatus = attention > 0 ? .needsAttention :
            errors > 0 ? .error : working > 0 ? .working : done > 0 ? .done : .idle
        let count = attention > 0 ? attention : errors
        return HStack(spacing: 4) {
            SessionStateMark(status: state)
            if count > 0 {
                Text(count, format: .number)
                    .font(.footnote.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.primary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(count > 0 ? "\(state.spokenState), \(count)" : state.spokenState)
        .accessibilityHidden(state == .idle)
    }
}

// MARK: - Grouped card

/// The metrics every home list shares, so a session row and a project row line
/// up inside the same card and the section header sits over their tiles.
enum ListCard {
    static let cornerRadius: CGFloat = 18
    static let horizontalPadding: CGFloat = 14
    static let tileSize: CGFloat = 32
    static let tileSpacing: CGFloat = 12
    /// The hairline starts at the title, past the tile.
    static let separatorInset: CGFloat = horizontalPadding + tileSize + tileSpacing
    /// The cell margin outside the card; callers pass it to `UIHostingConfiguration`.
    static let outerMargin: CGFloat = 16
    /// Where a section header's text starts, over the tiles' leading edge.
    static let headerInset: CGFloat = outerMargin + horizontalPadding
}

/// One icon column shared by workspace initials, folders and agent marks.
struct ListTile<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        content.frame(width: ListCard.tileSize, height: ListCard.tileSize)
    }
}

struct ListChevron: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var isExpanded = false

    var body: some View {
        Image(systemName: "chevron.right")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(.tertiary)
            .rotationEffect(.degrees(isExpanded ? 90 : 0))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.1), value: isExpanded)
            .accessibilityHidden(true)
    }
}

extension View {
    /// One row's slice of its group's card: only the group's outer corners
    /// round, and the hairline runs under every row but the last.
    func listCard(
        isFirst: Bool,
        isLast: Bool,
        isHighlighted: Bool = false,
        separatorLeadingInset: CGFloat = ListCard.separatorInset
    ) -> some View {
        let radius = ListCard.cornerRadius
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: isFirst ? radius : 0,
            bottomLeadingRadius: isLast ? radius : 0,
            bottomTrailingRadius: isLast ? radius : 0,
            topTrailingRadius: isFirst ? radius : 0,
            style: .continuous
        )
        return self
            .padding(.horizontal, ListCard.horizontalPadding)
            .padding(.vertical, 10)
            // Fill whatever height the hosting cell settles on (its self-sizing
            // floor can exceed the row's ideal height), so the content centers
            // and the separator pins to the real cell bottom.
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .bottom) {
                if !isLast {
                    RowSeparator(leadingInset: separatorLeadingInset)
                        .padding(.trailing, ListCard.horizontalPadding)
                }
            }
            .background(Color(uiColor: isHighlighted ? ThemeChrome.cardHighlighted : ThemeChrome.card), in: shape)
            .contentShape(shape)
    }
}

extension UITableView {
    /// Expands or collapses child session rows under a `ProjectRow` header (`row 0`)
    /// as a single rigid drawer without UIKit's multi-cell cross-fade or cell squashing.
    func animateDrawerToggle(
        inSection section: Int,
        headerRow: Int = 0,
        childCount: Int,
        nowExpanded: Bool,
        updateHeaderCell: (UITableViewCell) -> Void
    ) {
        let headerPath = IndexPath(row: headerRow, section: section)
        let childPaths = (0..<childCount).map { IndexPath(row: headerRow + $0 + 1, section: section) }
        if let headerCell = cellForRow(at: headerPath) {
            headerCell.layer.zPosition = 10
            updateHeaderCell(headerCell)
            headerCell.layoutIfNeeded()
        }
        guard !childPaths.isEmpty else {
            return
        }

        UIView.performWithoutAnimation {
            performBatchUpdates {
                if nowExpanded {
                    insertRows(at: childPaths, with: .none)
                } else {
                    deleteRows(at: childPaths, with: .none)
                }
            }
            layoutIfNeeded()
        }

        if nowExpanded && !UIAccessibility.isReduceMotionEnabled {
            let slideOffset: CGFloat = -10
            let childCells = childPaths.compactMap { cellForRow(at: $0) }
            for cell in childCells {
                cell.layer.zPosition = 0
                cell.transform = CGAffineTransform(translationX: 0, y: slideOffset)
            }
            let lowerCells = indexPathsForVisibleRows?
                .filter { $0.section > section }
                .compactMap { cellForRow(at: $0) } ?? []
            for cell in lowerCells {
                cell.transform = CGAffineTransform(translationX: 0, y: slideOffset)
            }
            UIView.animate(
                withDuration: 0.18,
                delay: 0,
                usingSpringWithDamping: 0.95,
                initialSpringVelocity: 0,
                options: [.curveEaseOut, .allowUserInteraction, .beginFromCurrentState]
            ) {
                for cell in childCells {
                    cell.transform = .identity
                }
                for cell in lowerCells {
                    cell.transform = .identity
                }
            }
        }
    }
}

// MARK: - Scrolling title bar

extension UITableView {
    /// Puts a page's title bar into the scroll content, so it scrolls away with
    /// the rows the way Rex's header does, instead of standing pinned over them.
    /// The owner calls `sizeScrollingHeaderToFit()` from `viewDidLayoutSubviews`,
    /// because a table header never sizes itself.
    func setScrollingHeader(_ bar: UIView, horizontalInset: CGFloat, top: CGFloat, bottom: CGFloat) {
        let container = UIView()
        bar.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(bar)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: container.topAnchor, constant: top),
            bar.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: horizontalInset),
            bar.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -horizontalInset),
            bar.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -bottom),
        ])
        tableHeaderView = container
    }

    func sizeScrollingHeaderToFit() {
        guard let header = tableHeaderView, bounds.width > 0 else { return }
        let height = header.systemLayoutSizeFitting(
            CGSize(width: bounds.width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required,
            verticalFittingPriority: .fittingSizeLevel
        ).height
        let size = CGSize(width: bounds.width, height: height)
        guard header.frame.size != size else { return }
        header.frame.size = size
        // Reassigning is what makes the table re-read the header's height.
        tableHeaderView = header
    }
}

/// The system-separator hairline, drawn inside the row (UIKit's own table
/// separators can't do this layout: grouped tables add full-width borders at
/// section edges, and plain tables pin their headers).
struct RowSeparator: View {
    let leadingInset: CGFloat

    var body: some View {
        Rectangle()
            .fill(Color(uiColor: .separator))
            .frame(height: 1 / UIScreen.main.scale)
            .padding(.leading, leadingInset)
    }
}

// MARK: - Workspace grouping

/// One workspace's containers — the group a list draws as a section. The Mac's
/// tree is Device → Workspace → Project → Session, and a phone list that
/// flattens it pours every machine's rows into one column, where a VPS clone is
/// indistinguishable from a local one. The workspace is the group; `deviceAlias`
/// is the machine it is on, named in the header the way the Mac names it, and
/// never a level you navigate.
struct WorkspaceGroup {
    let id: String
    let name: String
    var deviceAlias: String?
    var projects: [MockProject]

    /// The machine to put after the workspace name, and nil when there is
    /// nothing to add: this Mac carries no mark — being on the machine you
    /// paired with is the absence of one — and neither does a workspace already
    /// named after its box, where the header says it once. Both rules are the
    /// desktop sidebar's.
    var machineLabel: String? {
        guard let deviceAlias,
              deviceAlias.caseInsensitiveCompare(name) != .orderedSame
        else { return nil }
        return deviceAlias
    }

    /// Every session in the group's containers, in roster order — what the
    /// session tabs (Terminals, Chats) list under the header, where the
    /// container itself is the tab and only its sessions are rows.
    var sessions: [MockSession] { projects.flatMap(\.sessions) }

    /// Containers grouped by workspace. Workspaces keep the order the Mac pushed
    /// them in — the sidebar's own order — and only the projects inside a group
    /// re-sort when the caller asks for Name, so switching sort never reshuffles
    /// the machines out from under the user.
    static func grouped(_ projects: [MockProject], sortedByName: Bool = false) -> [WorkspaceGroup] {
        var groups: [WorkspaceGroup] = []
        var indexByWorkspace: [String: Int] = [:]
        for project in projects {
            if let index = indexByWorkspace[project.workspaceID] {
                if project.deviceAlias == nil {
                    groups[index].deviceAlias = nil
                }
                groups[index].projects.append(project)
                continue
            }
            indexByWorkspace[project.workspaceID] = groups.count
            groups.append(WorkspaceGroup(
                id: project.workspaceID,
                name: project.workspaceName,
                deviceAlias: project.deviceAlias,
                projects: [project]
            ))
        }
        guard sortedByName else { return groups }
        return groups.map { group in
            var sorted = group
            sorted.projects.sort {
                $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending
            }
            return sorted
        }
    }
}

extension Array where Element == WorkspaceGroup {
    /// Whether the sections are headed by their workspace. One unnamed local
    /// workspace is the case almost everyone is in, and the Mac hides its own
    /// workspace switcher there too — the page title already says what the list
    /// is. A second workspace, or one that names a machine, is what makes the
    /// grouping worth a header.
    var namesWorkspaces: Bool {
        count > 1 || contains { $0.deviceAlias != nil && !$0.name.isEmpty }
    }
}

/// A gray label capping a workspace group, with room for one
/// trailing detail — the machine that workspace is on. Mail and Files head their
/// groups the same way: the account or location names the section, and the rows
/// underneath say nothing more about where they live.
///
/// The detail keeps its own case. It is an `~/.ssh/config` alias, a literal the
/// user typed, and uppercasing it would make it something they can't find again.
final class WorkspaceSectionHeaderView: UITableViewHeaderFooterView {
    static let reuseID = "workspaceSectionHeader"
    /// The height a table should give it — the Projects list's, so the three
    /// workspace-grouped lists cap their groups identically.
    static let height: CGFloat = 40

    private let label = UILabel()
    private let detailLabel = UILabel()

    override init(reuseIdentifier: String?) {
        super.init(reuseIdentifier: reuseIdentifier)
        label.font = .systemFont(ofSize: 15, weight: .semibold)
        label.textColor = ThemeChrome.listDetail
        label.translatesAutoresizingMaskIntoConstraints = false
        detailLabel.font = .systemFont(ofSize: 15, weight: .regular)
        detailLabel.textColor = ThemeChrome.listDetail
        detailLabel.textAlignment = .right
        // The workspace name is the section's identity; the machine gives way
        // when there isn't room for both.
        detailLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        detailLabel.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(label)
        contentView.addSubview(detailLabel)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(
                equalTo: contentView.leadingAnchor, constant: ListCard.headerInset),
            label.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -8),
            detailLabel.leadingAnchor.constraint(
                greaterThanOrEqualTo: label.trailingAnchor, constant: 8),
            detailLabel.trailingAnchor.constraint(
                equalTo: contentView.trailingAnchor, constant: -ListCard.headerInset),
            detailLabel.firstBaselineAnchor.constraint(equalTo: label.firstBaselineAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configure(title: String, detail: String? = nil) {
        // The name as the user wrote it, like Rex's project headers: a
        // workspace is a proper noun, and caps make it one you can't search for.
        label.text = title
        detailLabel.text = detail
        detailLabel.isHidden = detail == nil
        isAccessibilityElement = true
        accessibilityTraits = .header
        // VoiceOver reads the group once, so the machine belongs in the same
        // breath as the name rather than as a second, orphaned element.
        accessibilityLabel = detail.map { "\(title), \(localized("on \($0)"))" } ?? title
    }
}

// MARK: - Empty state view

/// The centered zero state — a quiet glyph (or spinner), a title, a line of
/// guidance, and an optional pill button. Modeled on Messages/Telegram's empty
/// inbox: never fake content, always a status + a next step.
final class ListEmptyStateView: UIView {
    private let icon = UIImageView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let titleLabel = UILabel()
    private let messageLabel = UILabel()
    private let actionButton = UIButton(type: .system)
    /// Fired when the pill button is tapped (only shown when it has a title).
    var onAction: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)

        icon.contentMode = .center
        icon.tintColor = .tertiaryLabel
        icon.preferredSymbolConfiguration = .init(pointSize: 44, weight: .regular)
        spinner.color = .secondaryLabel
        spinner.hidesWhenStopped = true

        titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
        titleLabel.textColor = .label
        titleLabel.textAlignment = .center
        titleLabel.numberOfLines = 0

        messageLabel.font = .systemFont(ofSize: 15)
        messageLabel.textColor = .secondaryLabel
        messageLabel.textAlignment = .center
        messageLabel.numberOfLines = 0

        actionButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        actionButton.addAction(UIAction { [weak self] _ in self?.onAction?() }, for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [icon, spinner, titleLabel, messageLabel, actionButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 8
        stack.setCustomSpacing(16, after: icon)
        stack.setCustomSpacing(20, after: messageLabel)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        // Hidden arranged views collapse to zero height.
        let actionHeight = actionButton.heightAnchor.constraint(greaterThanOrEqualToConstant: MobileControlMetrics.target)
        actionHeight.priority = .defaultHigh
        actionHeight.isActive = true
        actionButton.widthAnchor.constraint(greaterThanOrEqualToConstant: MobileControlMetrics.target).isActive = true
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            // Nudged above dead-center so it reads as content, not a modal.
            stack.centerYAnchor.constraint(equalTo: centerYAnchor, constant: -44),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 44),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -44),
        ])
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configure(icon glyph: HugeIcon?, title: String, message: String, actionTitle: String?, busy: Bool) {
        if let glyph {
            icon.image = glyph.strokeImage(boxSize: 44)
            icon.isHidden = false
        } else {
            icon.isHidden = true
        }
        if busy { spinner.startAnimating() } else { spinner.stopAnimating() }
        titleLabel.text = title
        messageLabel.text = message
        if let actionTitle {
            actionButton.setTitle(actionTitle, for: .normal)
            actionButton.isHidden = false
        } else {
            actionButton.isHidden = true
        }
    }
}
