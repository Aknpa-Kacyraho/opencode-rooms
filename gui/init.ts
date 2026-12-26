import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Any = any

function stamp(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function workspaceName(dir?: string): string {
  if (!dir) return "未记录工作区"
  const parts = String(dir).replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean)
  if (parts.length <= 2) return parts.join("/")
  return `…/${parts.slice(-2).join("/")}`
}

function stripLeadingMentions(text: string, names: string[]): string {
  let s = String(text ?? "").replace(/^\s+/, "")
  let changed = true
  while (changed) {
    changed = false
    for (const name of names) {
      if (!name) continue
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const re = new RegExp(`^@${escaped}(?=$|[\\s,，:：、])[\\s,，:：、]*`)
      if (re.test(s)) {
        s = s.replace(re, "")
        changed = true
      }
    }
  }
  return s.trim() ? s.trim() : text
}

const AVATAR_FILLS = ["avatar-cyan", "avatar-green", "avatar-blue", "avatar-purple", "avatar-orange", "avatar-pink", "avatar-yellow", "avatar-red"]

function avatarFill(seed: string): Any {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return AVATAR_FILLS[h % AVATAR_FILLS.length]
}

function downgradeHeadings(text: string): string {
  let inFence = false
  return String(text ?? "")
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line
      return line.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/, "**$1**")
    })
    .join("\n")
}

function taskStateLabel(state: string): string {
  switch (state) {
    case "assigned":
      return "已指派"
    case "running":
      return "进行中"
    case "blocked":
      return "阻塞"
    case "waiting_decision":
      return "待决策"
    case "review":
      return "待审核"
    case "done":
      return "完成"
    case "failed":
      return "失败"
    case "cancelled":
      return "已取消"
    default:
      return state
  }
}

export default plugin.defineWindow((ctx: Any) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Tabs = ctx.GetService("Tabs")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const Terminal = ctx.GetService("Terminal")
  const Process = ctx.GetService("Process")
  const App = ctx.GetService("App")
  const changed = ctx.CreateSignal()

  const roomNameEditor = ctx.CreateEditor("")
  const candidateSearch = ctx.CreateEditor("")
  const roomSearchEditor = ctx.CreateEditor("")
  const messageEditor = ctx.CreateEditor("")
  const decisionNoteEditor = ctx.CreateEditor("")

  let overview: Any = { rooms: [], pendingDecisions: [], activeRuns: [] }
  let state: Any = null
  const drafts = new Map<string, { text: string; targets: Record<string, boolean>; passive: boolean }>()
  let selectedRoomId = ""
  let tab = "chat"
  let newRoomMode = "flat"
  let selectedTargets: Record<string, boolean> = {}
  let lastError = ""
  let busy = false
  let expandedDecision = ""
  let decisionNoteKey = ""
  let passiveNote = false
  let lastSig = ""
  let readingAnchor = ""
  let atBottom = true
  let scrollEpoch = 0
  let knownPending: Record<string, boolean> = {}
  let pendingInitialized = false
  let runningTestId = ""
  let testTerminals: Record<string, Any> = {}
  let testExits: Record<string, number | undefined> = {}
  let sending = false
  let showNewRoom = false
  let showRoomList = false
  let showArchived = false
  let confirmArchiveId = ""
  let confirmDeleteId = ""
  let confirmExitManaged = false
  let confirmDemoteId = ""
  let confirmRemoveId = ""
  let candidateLimit = 5
  let historyLimit = 10
  let showInbox = false
  let showMenu = false
  let showTargets = false
  let messageActions = ""
  let focusedDecision = ""
  let expandedMessages: Record<string, boolean> = {}
  let refreshSeq = 0
  let currentDirectory = ""
  const adminToken = String(ctx.options?.adminToken ?? ctx.options?.token ?? "")
  const isWindows = /win/i.test(String(App?.Platform ?? ""))

  function bump() {
    changed.Fire()
  }

  type MemberStatus = { busy: boolean; label: string; detail: string; color: "status-success" | "status-warning" | "text-weak" }
  const statuses = new Map<string, MemberStatus>()
  const activeStates = new Set(["assigned", "running", "blocked", "waiting_decision", "review"])

  function indexActivity(snapshot: Any) {
    const tasks = new Map<string, Any>()
    const notes = new Map<string, string>()
    for (const task of snapshot?.tasks ?? []) {
      const id = task.assignedToMemberId
      if (id && activeStates.has(task.state) && !tasks.has(id)) tasks.set(id, task)
    }
    for (const msg of snapshot?.messages ?? []) {
      if (msg.kind === "status") notes.set(msg.senderMemberId, msg.text)
    }
    return { tasks, notes }
  }

  let activity = indexActivity(null)

  function memberStatus(m: Any): MemberStatus {
    const cached = statuses.get(m.id)
    if (cached) return cached
    let busy = false
    try {
      busy = !!Sessions.Get(m.agent?.sessionId)?.busy
    } catch {}
    const task = activity.tasks.get(m.id)
    const attention = task?.state === "blocked" || task?.state === "waiting_decision"
    const status: MemberStatus = {
      busy,
      label: busy ? "执行中" : task ? taskStateLabel(task.state) : "空闲",
      detail: task ? `${taskStateLabel(task.state)} · ${task.objective}` : activity.notes.get(m.id) || (busy ? "运行中" : "等待任务"),
      color: busy ? "status-success" : attention ? "status-warning" : "text-weak",
    }
    statuses.set(m.id, status)
    return status
  }

  function openSession(sessionId?: string) {
    if (!sessionId) return
    try {
      const tabId = Tabs.Open({ sessionId, focus: true })
      if (tabId) return
    } catch (error) {
      lastError = `无法打开会话：${error instanceof Error ? error.message : String(error)}`
      bump()
      return
    }
    lastError = "无法打开会话：当前窗口未启用标签页"
    bump()
  }

  async function rpc(method: string, rawInput: Any = {}, seq?: number): Promise<Any> {
    const input =
      adminToken && rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) && !("token" in rawInput)
        ? { ...rawInput, token: adminToken }
        : rawInput
    try {
      const res = await Server.RpcAsync("rooms", method, input)
      if (seq !== undefined && seq !== refreshSeq) return null
      if (!res.ok) {
        const detail = res.json?.message || res.json?.error || res.text
        lastError = `RPC ${method} 失败（${res.status}）${detail ? ": " + String(detail).slice(0, 200) : res.error ? ": " + res.error : ""}`
        bump()
        return null
      }
      const body = res.json ?? {}
      return body.output ?? body
    } catch (error) {
      if (seq !== undefined && seq !== refreshSeq) return null
      lastError = `RPC ${method} 失败：${error instanceof Error ? error.message : String(error)}`
      bump()
      return null
    }
  }

  function notifyPending(pending: Any[]) {
    const nextSeen: Record<string, boolean> = {}
    for (const d of pending) nextSeen[d.id] = true
    if (!pendingInitialized) {
      pendingInitialized = true
      knownPending = nextSeen
      return
    }
    for (const d of pending) {
      if (knownPending[d.id]) continue
      const isTest = d.category === "player_test"
      const room = (overview.rooms ?? []).find((r: Any) => r.id === d.roomId)
      const openDecision = () => {
        void selectRoom(d.roomId, "decisions", d.id)
        try {
          Layout.OpenPanel("rooms")
        } catch {}
      }
      try {
        Toast.Show({
          title: isTest ? "请玩家测试" : "Rooms：待你决定",
          description: `${room?.name ? room.name + " · " : ""}${d.title}`,
          variant: "default",
          duration: 10,
          actions: [{ label: "查看", run: openDecision }],
        })
      } catch {}
    }
    knownPending = nextSeen
  }

  function cleanupTestTerminals(nextState: Any) {
    if (!nextState?.decisions) return
    const pendingIds = new Set((nextState.decisions ?? []).filter((d: Any) => d.state === "pending").map((d: Any) => d.id))
    for (const id of Object.keys(testTerminals)) {
      if (pendingIds.has(id)) continue
      try {
        testTerminals[id]?.Close?.()
      } catch {}
      delete testTerminals[id]
      delete testExits[id]
      if (runningTestId === id) runningTestId = ""
    }
  }

  async function refresh(roomId: string = selectedRoomId, force = false) {
    const seq = ++refreshSeq
    let errorCleared = false
    const ov = await rpc("overview", {}, seq)
    if (seq !== refreshSeq) return
    if (!ov) return
    // A successful poll clears a stale connection banner (e.g. shown during plugin hot-reload).
    if (lastError.startsWith("RPC overview 失败")) {
      lastError = ""
      errorCleared = true
    }
    let nextState = state
    if (roomId) {
      const s = await rpc("getRoomState", { roomId }, seq)
      if (seq !== refreshSeq || roomId !== selectedRoomId) return
      if (s) {
        nextState = s
        if (lastError.startsWith("RPC getRoomState 失败")) {
          lastError = ""
          errorCleared = true
        }
      }
    } else {
      nextState = null
    }
    if (roomId !== selectedRoomId) return
    overview = ov
    if (!ov.pendingDecisions?.length) showInbox = false
    const sig = JSON.stringify([overview, nextState])
    if (!force && sig === lastSig) {
      if (errorCleared) bump()
      return
    }
    lastSig = sig
    state = nextState
    activity = indexActivity(state)
    cleanupTestTerminals(nextState)
    if (nextState?.members) {
      const valid = new Set(nextState.members.map((m: Any) => m.id))
      const filtered: Record<string, boolean> = {}
      for (const [id, on] of Object.entries(selectedTargets)) if (valid.has(id)) filtered[id] = on
      if (!valid.size) showTargets = false
      if (Object.values(selectedTargets).some(Boolean) && !Object.values(filtered).some(Boolean)) {
        passiveNote = true
        lastError = "所选成员已离开，已切换为仅记录。请重新选择收件人。"
      }
      selectedTargets = filtered
    }
    notifyPending(overview?.pendingDecisions ?? [])
    bump()
  }

  async function selectRoom(roomId: string, targetTab: string = "chat", decisionId = "") {
    if (selectedRoomId !== roomId) {
      if (selectedRoomId) {
        const text = messageEditor.Text()
        if (text || passiveNote || Object.values(selectedTargets).some(Boolean)) {
          drafts.set(selectedRoomId, { text, targets: selectedTargets, passive: passiveNote })
        } else drafts.delete(selectedRoomId)
      }
      const draft = drafts.get(roomId)
      drafts.delete(roomId)
      messageEditor.SetText(draft?.text ?? "")
      selectedTargets = draft?.targets ?? {}
      passiveNote = draft?.passive ?? false
      selectedRoomId = roomId
      candidateSearch.SetText("")
      candidateLimit = 5
      historyLimit = 10
      confirmExitManaged = false
      confirmDemoteId = ""
      confirmRemoveId = ""
      expandedMessages = {}
    }
    showInbox = false
    showMenu = false
    showTargets = false
    messageActions = ""
    showNewRoom = false
    focusedDecision = decisionId
    expandedDecision = decisionId
    showRoomList = false
    confirmArchiveId = ""
    confirmDeleteId = ""
    tab = targetTab
    state = null
    lastSig = ""
    atBottom = true
    scrollEpoch++
    runningTestId = ""
    bump()
    await refresh(roomId, true)
  }

  async function createRoom() {
    const name = roomNameEditor.Text().trim()
    if (!name) {
      lastError = "请先填写房间名称"
      bump()
      return
    }
    if (busy) return
    busy = true
    bump()
    const room = await rpc("createRoom", { name, mode: newRoomMode, objective: "" })
    busy = false
    if (room?.id) {
      roomNameEditor.SetText("")
      lastError = ""
      showNewRoom = false
      await selectRoom(room.id, "chat")
    } else bump()
  }

  async function archiveRoom(roomId: string) {
    if (busy) return
    busy = true
    bump()
    try {
      const res = await rpc("archiveRoom", { roomId })
      confirmArchiveId = ""
      if (res) {
        lastError = ""
        showRoomList = false
        if (selectedRoomId === roomId) {
          const next = (overview?.rooms ?? []).find((r: Any) => r.id !== roomId)
          await selectRoom(next?.id ?? "")
        } else await refresh()
      }
    } finally {
      busy = false
      bump()
    }
  }

  async function unarchiveRoom(roomId: string) {
    if (busy) return
    busy = true
    bump()
    try {
      const res = await rpc("unarchiveRoom", { roomId })
      if (res) lastError = ""
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  async function deleteArchivedRoom(roomId: string) {
    if (busy) return
    busy = true
    bump()
    try {
      const res = await rpc("deleteRoom", { roomId })
      confirmDeleteId = ""
      if (res) {
        drafts.delete(roomId)
        lastError = ""
      }
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  async function addMember(sessionId: string, role: "worker" | "manager", title?: string, directory?: string) {
    if (!selectedRoomId || !sessionId || busy) return
    busy = true
    bump()
    const room = state?.room
    const finalRole = room?.mode === "managed" && !room?.rootManagerMemberId ? "manager" : role
    const res = await rpc("addMember", {
      roomId: selectedRoomId,
      sessionId,
      name: title || `session-${sessionId.slice(-4)}`,
      role: finalRole,
      directory,
    })
    busy = false
    if (res) lastError = ""
    await refresh()
  }

  async function removeMember(memberId: string) {
    if (!selectedRoomId || busy) return
    busy = true
    bump()
    const res = await rpc("removeMember", { roomId: selectedRoomId, memberId })
    busy = false
    confirmRemoveId = ""
    if (res) lastError = ""
    await refresh()
  }

  async function resumeStage() {
    if (!selectedRoomId || busy) return
    busy = true
    bump()
    try {
      const res = await rpc("resumeStage", { roomId: selectedRoomId })
      if (res) lastError = ""
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  async function exitManagedMode() {
    if (!selectedRoomId || busy) return
    busy = true
    bump()
    try {
      const res = await rpc("setRoomMode", { roomId: selectedRoomId, mode: "flat" })
      confirmExitManaged = false
      confirmDemoteId = ""
      confirmRemoveId = ""
      if (res) lastError = ""
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  async function makeManager(memberId: string) {
    if (!selectedRoomId || busy) return
    busy = true
    bump()
    const res = await rpc("setManager", { roomId: selectedRoomId, memberId })
    busy = false
    if (res) lastError = ""
    await refresh()
  }

  async function sendMessage(textOverride?: string) {
    if (!selectedRoomId || busy || sending) return
    const text = (textOverride ?? messageEditor.Text()).trim()
    if (!text) return
    const roomId = selectedRoomId
    const passive = passiveNote
    const recipients = JSON.stringify(selectedTargets)
    sending = true
    bump()
    try {
      const targets = passiveNote ? [] : Object.keys(selectedTargets).filter((k) => selectedTargets[k])
      const res = await rpc("sendHumanMessage", { roomId, text, targets, expectsReply: "yes", passive })
      if (res) {
        if (roomId !== selectedRoomId) {
          const draft = drafts.get(roomId)
          if (draft && draft.text.trim() === text && draft.passive === passive && JSON.stringify(draft.targets) === recipients) drafts.delete(roomId)
          return
        }
        if (messageEditor.Text().trim() === text && passiveNote === passive && JSON.stringify(selectedTargets) === recipients) {
          showTargets = false
          messageEditor.SetText("")
          selectedTargets = {}
          passiveNote = false
        }
        lastError = ""
        atBottom = true
        scrollEpoch++
        await refresh()
      }
    } finally {
      sending = false
      bump()
    }
  }

  async function continueMember(memberId: string, name: string) {
    if (!selectedRoomId || sending) return
    sending = true
    bump()
    try {
      const res = await rpc("sendHumanMessage", {
        roomId: selectedRoomId,
        text: `请继续你刚才承诺的下一步工作，直接执行工具操作；不要只汇报计划或说“接下来要做”。如果确实需要我测试/决定，请调用 room_test_request / room_decision_request。`,
        targets: [memberId],
        expectsReply: "yes",
      })
      if (res) {
        lastError = ""
        await refresh()
      }
    } finally {
      sending = false
      bump()
    }
  }

  function copyMessage(text: string) {
    try {
      System.CopyText(text)
      Toast.Info("已复制全文", text.length > 60 ? `${text.length} 字` : "")
    } catch (error) {
      lastError = `复制失败：${error instanceof Error ? error.message : String(error)}`
      bump()
    }
  }

  async function resolveDecision(decisionId: string, kind: string, optionId?: string, instruction?: string): Promise<Any> {
    if (busy) return null
    busy = true
    bump()
    let res: Any = null
    try {
      const payload: Any = {
        decisionId,
        kind,
        selectedOptionId: optionId,
        idempotencyKey: stamp(),
      }
      if (instruction && instruction.trim()) payload.instruction = instruction.trim()
      res = await rpc("resolveDecision", payload)
      if (res) {
        lastError = ""
        decisionNoteKey = ""
        decisionNoteEditor.SetText("")
        const pty = testTerminals[decisionId]
        if (pty) {
          try {
            pty.Close?.()
          } catch {}
        }
        delete testTerminals[decisionId]
        delete testExits[decisionId]
        if (runningTestId === decisionId) runningTestId = ""
      }
      await refresh()
    } finally {
      busy = false
      bump()
    }
    return res
  }

  function openDecisionNote(key: string) {
    decisionNoteKey = key
    decisionNoteEditor.SetText("")
    bump()
  }

  async function submitDecisionNote(decisionId: string, kind: string, optionId?: string) {
    const text = decisionNoteEditor.Text().trim()
    if (kind === "reject") {
      await resolveDecision(decisionId, "reject", undefined, text || undefined)
    } else if (text) {
      await resolveDecision(decisionId, "new_instruction", optionId, text)
    } else if (optionId) {
      await resolveDecision(decisionId, "select_option", optionId)
    }
  }

  async function controlRun(method: string, payload: Any = {}) {
    if (busy) return
    const run = state?.run ?? overview?.activeRuns?.[0]
    if (!run) return
    busy = true
    bump()
    try {
      const res = await rpc(method, { runId: run.id, ...payload })
      if (res) lastError = ""
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  async function startRun() {
    if (busy) return
    const room = state?.room
    if (!room) return
    busy = true
    bump()
    try {
      const res = await rpc("startRun", { roomId: room.id, objective: room.objective || room.name })
      if (res) lastError = ""
      await refresh()
    } finally {
      busy = false
      bump()
    }
  }

  function currentWorkspace(): string {
    if (currentDirectory) return currentDirectory
    const memberDir = (state?.members ?? []).map((m: Any) => m.agent?.directory).find(Boolean)
    return memberDir || "."
  }

  function copyTestLaunch(value: string) {
    try {
      System.CopyText(value)
      Toast.Info("已复制", value)
    } catch (error) {
      lastError = `复制失败：${error instanceof Error ? error.message : String(error)}`
      bump()
    }
  }

  function startTest(d: Any) {
    const launch = d.test?.launch
    if (!launch?.value) return
    if (launch.kind === "url") {
      try {
        System.OpenExternal(launch.value)
      } catch {
        copyTestLaunch(launch.value)
      }
      return
    }
    if (launch.kind === "file") {
      const path = launch.value
      let opened = false
      try {
        opened = !!System.OpenPath(path)
      } catch {}
      // OpenPath is confined to the active workspace; a member's build may live in another workspace.
      if (!opened && /\.(exe|bat|cmd|ps1|sh|app)$/i.test(path)) {
        try {
          const dir = path.replace(/[\\/][^\\/]+$/, "")
          Process.Spawn({ program: path, cwd: dir || undefined, detached: true })
          opened = true
          Toast.Info("已启动", path)
        } catch {}
      }
      if (!opened) {
        try {
          System.Reveal(path)
          Toast.Info("已在文件管理器中定位", path)
        } catch {
          copyTestLaunch(path)
        }
      }
      return
    }
    // command
    if (!Terminal?.Available?.()) {
      copyTestLaunch(launch.value)
      return
    }
    const cwd = launch.cwd || currentWorkspace()
    const directory = currentDirectory || cwd
    // Re-running: close the previous terminal first so its process does not leak.
    const oldPty = testTerminals[d.id]
    if (oldPty) {
      try {
        oldPty.Close?.()
      } catch {}
    }
    try {
      const pty = Terminal.Create({
        directory,
        cwd,
        title: d.test?.objective || d.title,
        command: isWindows ? "cmd.exe" : "/bin/sh",
        args: isWindows ? ["/c", launch.value] : ["-c", launch.value],
      })
      testTerminals[d.id] = pty
      testExits[d.id] = undefined
      runningTestId = d.id
      bump()
      pty.Exited.Connect((code?: number) => {
        // Keep the terminal surface mounted so the user can still read the output/exit code.
        if (testTerminals[d.id] === pty) {
          testExits[d.id] = code
          bump()
        }
      })
    } catch (error) {
      copyTestLaunch(launch.value)
      lastError = `无法启动终端：${error instanceof Error ? error.message : String(error)}`
      bump()
    }
  }

  function closeTest(d: Any) {
    const pty = testTerminals[d.id]
    try {
      pty?.Close?.()
    } catch {}
    delete testTerminals[d.id]
    delete testExits[d.id]
    if (runningTestId === d.id) runningTestId = ""
    bump()
  }

  function errorBanner() {
    if (!lastError) return null
    return ui.row(
      { w: "full", px: 10, py: 6, fill: "surface-1", border: "status-danger", borderWidth: 1, radius: 6, gap: 8, align: "center" },
      [
        ui.text(lastError, { size: 12, color: "status-danger", grow: 1 }),
        ui.button({ text: "关闭", size: "small", variant: "ghost", onPress: () => { lastError = ""; bump() } }),
      ],
    )
  }

  function navigate(next: string) {
    tab = next
    showMenu = false
    showTargets = false
    messageActions = ""
    showRoomList = false
    showNewRoom = false
    bump()
  }

  function roomBar(view: Any) {
    const rooms: Any[] = overview?.rooms ?? []
    const archived: Any[] = overview?.archivedRooms ?? []
    const pendingByRoom: Record<string, number> = {}
    for (const d of overview?.pendingDecisions ?? []) pendingByRoom[d.roomId] = (pendingByRoom[d.roomId] ?? 0) + 1
    const current = rooms.find((r: Any) => r.id === selectedRoomId) ?? state?.room
    const members: Any[] = state?.members ?? []
    const active = members.filter(m => memberStatus(m).busy).length
    const memberLabel = members.length ? `${members.length} 位成员${active ? ` · ${active} 人执行中` : ""}` : "＋ 添加成员"
    const openList = () => {
      showRoomList = !showRoomList
      showMenu = showTargets = showNewRoom = false
      confirmArchiveId = confirmDeleteId = ""
      bump()
    }
    const query = roomSearchEditor.Text().trim().toLowerCase()
    const filtered = query ? rooms.filter((r: Any) => String(r.name).toLowerCase().includes(query)) : rooms

    const roomList = showRoomList
      ? ui.col({ w: "full", gap: 4, px: 8, py: 8, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
          rooms.length > 8 || query
            ? ui.field({ key: "room-search", editor: roomSearchEditor, placeholder: "搜索房间…", size: "small", w: "full" })
            : null,
          ui.col({ w: "full", gap: 4, maxH: 260, scrollY: true }, [
            ...filtered.map((room: Any) => {
              const active = room.id === selectedRoomId
              const pending = pendingByRoom[room.id] ?? 0
              const confirming = confirmArchiveId === room.id
              return ui.col({ key: `room-row-${room.id}`, w: "full", gap: 4, px: 8, py: 6, radius: 6, fill: active ? "surface-2" : undefined }, [
                ui.row({ gap: 6, align: "center", w: "full" }, [
                  ui.box(
                    {
                      grow: 1,
                      minW: 0,
                      cursor: "pointer",
                      help: "切换到此房间",
                      onPress: view.Handler(() => {
                        showRoomList = false
                        confirmArchiveId = ""
                        void selectRoom(room.id)
                      }),
                    },
                    [ui.text(room.name, { size: 13, weight: active ? "semibold" : "regular", color: "text-strong", truncate: true })],
                  ),
                  pending > 0 ? ui.badge({ text: `${pending} 待决策`, variant: "warning" }) : null,
                  ui.text(room.mode === "managed" ? "管理" : "自由", { size: 10, color: "text-weak" }),
                  confirming
                    ? null
                    : ui.button({
                        key: `arch-${room.id}`,
                        text: "归档",
                        size: "small",
                        variant: "outline",
                        onPress: () => { confirmArchiveId = room.id; confirmDeleteId = ""; bump() },
                      }),
                ]),
                confirming
                  ? ui.col({ w: "full", gap: 4 }, [
                      ui.text("归档后保留历史，但不能再发消息/唤醒，可在已归档中恢复。", { size: 10, color: "text-weak", wrap: true }),
                      ui.row({ gap: 6, align: "center", w: "full" }, [
                        ui.button({ text: "取消", size: "small", variant: "ghost", onPress: () => { confirmArchiveId = ""; bump() } }),
                        ui.button({ text: "确认归档", size: "small", variant: "outline", disabled: busy, onPress: view.Handler(() => archiveRoom(room.id)) }),
                      ]),
                    ])
                  : null,
              ])
            }),
          ]),
          filtered.length === 0
            ? ui.text(query ? "没有匹配的房间" : "还没有房间，点「＋ 新建」开始", { size: 11, color: "text-weak" })
            : null,
          archived.length > 0
            ? ui.button({
                key: "toggle-archived",
                text: showArchived ? "收起已归档房间" : `查看已归档房间（${archived.length}）`,
                size: "small",
                variant: "ghost",
                onPress: () => { showArchived = !showArchived; bump() },
              })
            : null,
          showArchived
            ? ui.col({ w: "full", gap: 4 }, [
                ...archived.map((room: Any) => {
                  const confirming = confirmDeleteId === room.id
                  return ui.col({ key: `arch-row-${room.id}`, w: "full", gap: 4, px: 8, py: 6, radius: 6, fill: "surface-2" }, [
                    ui.row({ gap: 6, align: "center", w: "full" }, [
                      ui.box({ grow: 1, minW: 0 }, [ui.text(room.name, { size: 12, color: "text-weak", truncate: true })]),
                      ui.button({ key: `restore-${room.id}`, text: "恢复", size: "small", variant: "outline", onPress: view.Handler(() => unarchiveRoom(room.id)) }),
                      ui.button({
                        key: `del-${room.id}`,
                        text: "永久删除",
                        size: "small",
                        variant: "outline",
                        onPress: () => { confirmDeleteId = room.id; confirmArchiveId = ""; bump() },
                      }),
                    ]),
                    confirming
                      ? ui.col({ w: "full", gap: 4 }, [
                          ui.text("永久删除该房间所有消息/成员/任务/决策，无法恢复。", { size: 10, color: "status-danger", wrap: true }),
                          ui.row({ gap: 6, align: "center", w: "full" }, [
                            ui.button({ text: "取消", size: "small", variant: "ghost", onPress: () => { confirmDeleteId = ""; bump() } }),
                            ui.button({ text: "确认永久删除", size: "small", variant: "outline", disabled: busy, onPress: view.Handler(() => deleteArchivedRoom(room.id)) }),
                          ]),
                        ])
                      : null,
                  ])
                }),
              ])
            : null,
        ])
      : null

    return ui.col({ w: "full", gap: 6 }, [
      ui.row({ gap: 6, align: "center", w: "full" }, [
        tab !== "chat" && current ? ui.button({
          key: "tab-chat", text: "‹ 群聊", size: "small", variant: "ghost", onPress: () => navigate("chat"),
        }) : null,
        ui.col({ grow: 1, minW: 0, gap: 2 }, [
          ui.box({ key: "room-selector", w: "full", cursor: "pointer", help: "切换或管理房间", onPress: openList }, [
            ui.row({ w: "full", gap: 4, align: "center" }, [
              ui.text(current?.name ?? "选择房间", { size: 16, weight: "semibold", truncate: true, color: "text-strong" }),
              ui.text(showRoomList ? "▴" : "▾", { size: 11, color: "text-weak" }),
            ]),
          ]),
          state && tab === "chat" ? ui.box({
            key: "tab-members", cursor: "pointer", help: "查看成员和会话", onPress: () => navigate("members"),
          }, [ui.text(memberLabel, { size: 11, color: active ? "status-success" : "text-weak" })]) : null,
          state && tab !== "chat" ? ui.text(tab === "members" ? "成员管理" : "决策与验收", { size: 11, color: "text-weak" }) : null,
        ]),
        showRoomList || showNewRoom || !current ? ui.button({
          key: "new-room-toggle", text: showNewRoom ? "收起" : "＋ 新建", size: "small", variant: "ghost",
          onPress: () => { showNewRoom = !showNewRoom; showRoomList = showMenu = false; bump() },
        }) : null,
        ui.button({
          key: "room-menu", text: showMenu ? "收起" : "•••", size: "small", variant: "ghost", help: "房间操作、自动唤醒与刷新",
          onPress: () => { showMenu = !showMenu; showRoomList = showNewRoom = showTargets = false; bump() },
        }),
      ]),
      showMenu ? roomMenu(view) : null,
      roomList,
      showNewRoom
        ? ui.col({ w: "full", gap: 6, px: 8, py: 8, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
            ui.field({ key: "room-name", editor: roomNameEditor, placeholder: "房间名称", size: "small", w: "full" }),
            ui.row({ gap: 6, align: "center", w: "full" }, [
              ui.button({
                text: newRoomMode === "managed" ? "模式：管理" : "模式：自由",
                size: "small",
                variant: "outline",
                onPress: () => { newRoomMode = newRoomMode === "managed" ? "flat" : "managed"; bump() },
              }),
              ui.spacer(),
              ui.button({
                text: "取消",
                size: "small",
                variant: "ghost",
                onPress: () => { showNewRoom = false; bump() },
              }),
              ui.button({ text: "创建", size: "small", variant: "outline", disabled: busy, onPress: view.Handler(createRoom) }),
            ]),
          ])
        : null,
    ])
  }

  function messageList(view: Any) {
    const messages = state?.messages ?? []
    const members = state?.members ?? []
    const byId = new Map<string, Any>(members.map((m: Any) => [m.id, m]))
    const nameOf = (id: string) => byId.get(id)?.name ?? id?.slice?.(0, 10) ?? "system"
    if (messages.length === 0) return ui.col({ w: "full", gap: 5, px: 12, py: 16, align: "center" }, [
      ui.text("还没有消息", { size: 14, weight: "semibold" }),
      ui.text(members.length ? "选择成员定向发送，或直接发给全员。" : "先添加会话成员，或开启「仅记录」写下想法。", { size: 12, color: "text-weak", wrap: true }),
    ])
    const nodes: Any[] = []
    let prev: Any = null
    let day = ""

    for (const m of messages) {
      const date = new Date(m.createdAt)
      const nextDay = date.toDateString()
      if (nextDay !== day) {
        day = nextDay
        prev = null
        nodes.push(ui.row({ key: `day-${m.id}`, w: "full", justify: "center", py: 4 }, [
          ui.badge({ text: date.toLocaleDateString("zh-CN"), variant: "neutral" }),
        ]))
      }
      if (m.senderKind === "system") {
        nodes.push(ui.text(m.text, { key: `sys-${m.id}`, size: 11, color: "text-weak", wrap: true, textAlign: "center", w: "full", px: 8, py: 2 }))
        prev = { key: "system", time: Number(m.createdAt), kind: m.kind }
        continue
      }

      const senderMember = m.senderKind === "member" ? byId.get(m.senderMemberId) : null
      const who = m.senderKind === "human" ? "我" : nameOf(m.senderMemberId)
      const senderKey = m.senderKind === "member" ? `m:${m.senderMemberId}` : "human"
      const t = Number(m.createdAt)
      const groupStart = !prev || prev.key !== senderKey || t - prev.time > 120000 || prev.kind === "artifact" || m.kind === "artifact"
      prev = { key: senderKey, time: t, kind: m.kind }

      const targetIds: string[] = m.targets ?? []
      const targetMembers = targetIds.map((id) => byId.get(id)).filter(Boolean)
      const allMembers = members.length > 0 && targetIds.length === members.length && members.every((m: Any) => targetIds.includes(m.id))
      const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
      const whoNode = senderMember
        ? ui.box(
            {
              key: `who-${m.id}`,
              cursor: "pointer",
              label: `打开 ${senderMember.name} 的会话`,
              help: `点击打开会话：${senderMember.name} · ${workspaceName(senderMember.agent?.directory)}`,
              onPress: view.Handler(() => openSession(senderMember.agent?.sessionId)),
            },
            [ui.text(senderMember.name, { size: 13, weight: "semibold", color: "text-strong", truncate: true, maxW: 136 })],
          )
        : ui.text(who, { size: 13, weight: "semibold", color: "text-strong" })

      const kindBadge = m.kind === "artifact" ? ui.badge({ text: "产物", variant: "success" }) : null

      let notifyLine: Any = null
      if (targetIds.length > 0 && !allMembers) {
        const mentionNodes: Any[] = []
        for (const tm of targetMembers.slice(0, 3)) {
          mentionNodes.push(
            ui.box(
              {
                key: `to-${m.id}-${tm.id}`,
                cursor: "pointer",
                help: `打开会话：${tm.name} · ${workspaceName(tm.agent?.directory)}`,
                onPress: view.Handler(() => openSession(tm.agent?.sessionId)),
              },
              [ui.text(`@${tm.name}`, { size: 12, color: "text-interactive", weight: "semibold" })],
            ),
          )
        }
        if (targetMembers.length > 3) mentionNodes.push(ui.text(`+${targetMembers.length - 3}`, { size: 12, color: "text-weak" }))
        notifyLine = ui.row({ gap: 6, align: "center", w: "full", wrap: true }, [
          ui.text("通知", { size: 11, color: "text-weak" }),
          ...mentionNodes,
        ])
      }

      const targetNames = allMembers ? [...targetMembers.map((t: Any) => t.name), "所有人"] : targetMembers.map((t: Any) => t.name)
      const fullText = downgradeHeadings(stripLeadingMentions(m.text, targetNames))
      const isLong = fullText.length > 800 || String(fullText).split("\n").length > 16
      const showFull = !!expandedMessages[m.id]
      const preview = fullText.includes("\n\n") ? fullText.slice(0, 420).replace(/\s+\S*$/, "") : fullText.slice(0, 320).replace(/\s+\S*$/, "")
      const displayText = isLong && !showFull ? `${preview}\n\n…` : fullText
      const highlights = targetNames.map((n: string) => `@${n}`)
      const avatar = ui.box(
        {
          key: `av-${m.id}`,
          w: 28,
          h: 28,
          minW: 28,
          minH: 28,
          radius: 14,
          align: "center",
          justify: "center",
          fill: groupStart ? avatarFill(senderKey + who) : undefined,
        },
        groupStart ? [ui.text(who.slice(0, 1), { size: 12, weight: "bold", color: "avatar-text" })] : [],
      )
      nodes.push(
        ui.row({ key: `msg-${m.id}`, w: "full", gap: 8, align: "start", px: 4, mt: groupStart && nodes.length > 0 ? 10 : 0 }, [
          avatar,
          ui.col({ gap: 2, grow: 1, minW: 0 }, [
            groupStart
              ? ui.row({ gap: 6, align: "center", w: "full" }, [
                  whoNode,
                  ui.text(time, { size: 11, color: "text-weak" }),
                  kindBadge,
                  ui.spacer(),
                ])
              : null,
            notifyLine,
            ui.row({ w: "full", gap: 2, align: "start" }, [
              ui.col({ grow: 1, minW: 0 }, [
                ui.markdown({ key: `md-${m.id}`, source: displayText, size: "small", selectable: true, highlights: highlights.length ? highlights : undefined }),
              ]),
              ui.box({
                key: `actions-${m.id}`, cursor: "pointer", px: 4, py: 2, help: "消息操作",
                onPress: () => { messageActions = messageActions === m.id ? "" : m.id; bump() },
              }, [ui.text("···", { size: 12, color: "text-weaker" })]),
            ]),
            messageActions === m.id
              ? ui.row({ w: "full", gap: 4, align: "center" }, [
                  allMembers ? ui.text("已通知全员", { size: 11, color: "text-weak" }) : null,
                  ui.button({
                    key: `copy-${m.id}`,
                    text: "复制",
                    size: "small",
                    variant: "ghost",
                    help: "复制这条消息的完整原文",
                    onPress: view.Handler(() => copyMessage(String(m.text ?? ""))),
                  }),
                  senderMember
                    ? ui.button({
                        key: `cont-${m.id}`,
                        text: "继续",
                        size: "small",
                        variant: "ghost",
                        help: `唤醒 ${senderMember.name} 继续刚才承诺的下一步`,
                        onPress: view.Handler(() => continueMember(senderMember.id, senderMember.name)),
                      })
                    : null,
                ])
              : null,
            isLong
              ? ui.row({ gap: 6, align: "center", w: "full" }, [
                  ui.button({
                    key: `expand-${m.id}`,
                    text: showFull ? "收起" : `展开全文 · ${fullText.length} 字`,
                    size: "small",
                    variant: "outline",
                    onPress: () => {
                      expandedMessages = { ...expandedMessages, [m.id]: !showFull }
                      bump()
                    },
                  }),
                ])
              : null,
          ]),
        ]),
      )
    }
    return ui.col({ gap: 0, w: "full" }, nodes)
  }

  function composer(view: Any) {
    const members = state?.members ?? []
    const allTo = Object.keys(selectedTargets).filter((k) => selectedTargets[k])
    const names = members.filter((m: Any) => selectedTargets[m.id]).map((m: Any) => m.name)
    return ui.col({ w: "full", gap: 5, py: 4 }, [
      ui.divider(),
      showTargets && members.length ? ui.col({ w: "full", maxH: 120, scrollY: true, gap: 4 }, [
        ui.row({ gap: 4, align: "center", w: "full", wrap: true }, [
          ui.button({ key: "target-all", text: "全员", size: "small", variant: !allTo.length && !passiveNote ? "primary" : "ghost",
            onPress: () => { selectedTargets = {}; passiveNote = false; showTargets = false; bump() } }),

          ...members.map((m: Any) => {
            const st = memberStatus(m)
            const selected = !!selectedTargets[m.id]
            return ui.box(
              {
                key: `target-${m.id}`,
                px: 8,
                py: 4,
                radius: 12,
                border: selected ? "accent" : "border-weak",
                borderWidth: 1,
                fill: selected ? "accent-subtle" : "surface-2",
                cursor: "pointer",
                help: `${st.label} · ${st.detail} · 工作区：${m.agent?.directory ?? "未记录工作区"}`,
                onPress: view.Handler(() => {
                  passiveNote = false
                  selectedTargets = { ...selectedTargets, [m.id]: !selectedTargets[m.id] }
                  bump()
                }),
              },
              [
                ui.row({ gap: 4, align: "center" }, [
                  st.busy ? ui.text("●", { size: 9, color: "status-success" }) : null,
                  ui.text(`@${m.name}`, { size: 11, weight: selected ? "semibold" : "regular", color: selected ? "text-strong" : "text-base" }),
                ]),
              ],
            )
          }),
        ]),
      ]) : null,
      ui.field({
        key: `composer-${selectedRoomId}`,
        editor: messageEditor,
        placeholder: passiveNote ? "仅记录，不唤醒成员…" : allTo.length ? "发送给所选成员…" : "发给全员…",
        multiline: true,
        w: "full",
        onSubmit: view.Handler((ev: Any) => { void sendMessage(ev.text) }),
      }),
      ui.row({ gap: 6, align: "center", w: "full", wrap: true }, [
        ui.button({
          key: "toggle-targets", text: showTargets ? "完成" : passiveNote ? "@" : !members.length ? "＋ 成员" : allTo.length ? `@ ${allTo.length} 人` : "@ 全员",
          size: "small", variant: allTo.length || showTargets ? "outline" : "ghost",
          help: names.join("、") || "选择要唤醒的成员",
          onPress: () => {
            if (!members.length) return navigate("members")
            showTargets = !showTargets
            showMenu = showRoomList = showNewRoom = false
            bump()
          },
        }),
        ui.button({
          text: passiveNote ? "✓ 仅记录" : "仅记录",
          size: "small",
          variant: passiveNote ? "primary" : "ghost",
          help: "开启后只写入房间记录，不唤醒任何人（会清空已选 @ 目标）",
          onPress: () => { showTargets = false; passiveNote = !passiveNote; if (passiveNote) selectedTargets = {}; bump() },
        }),
        ui.spacer(),
        ui.button({ key: "send-message", help: isWindows ? "Ctrl+Enter 发送" : "Mod+Enter 发送", text: sending ? "发送中…" : passiveNote ? "保存记录" : "发送", size: "small", variant: "primary", disabled: busy || sending || !messageEditor.Text().trim(), onPress: view.Handler(() => sendMessage()) }),
      ]),
    ])
  }

  function chatTab(view: Any) {
    const messages = state?.messages ?? []
    const index = atBottom ? -1 : messages.findIndex((m: Any) => m.id === readingAnchor)
    const unread = index < 0 ? 0 : messages.length - index - 1
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 6 }, [
      ui.col(
        {
          key: `chat-scroll-${scrollEpoch}`,
          w: "full",
          grow: 1,
          minH: 0,
          scrollY: true,
          stickBottom: true,
          gap: 4,
          px: 4,
          py: 4,
          onScroll: view.Handler((ev: Any) => {
            const nearBottom = (ev.maxY ?? 0) - (ev.y ?? 0) <= 80
            if (nearBottom !== atBottom) {
              readingAnchor = nearBottom ? "" : messages[messages.length - 1]?.id ?? ""
              atBottom = nearBottom
              bump()
            }
          }),
        },
        [view.Memo("chat-messages", changed.Version(), () => messageList(view))],
      ),
      !atBottom
        ? ui.row({ w: "full", justify: "center" }, [
            ui.button({
              text: unread ? `↓ ${unread} 条新消息` : "↓ 回到底部",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => {
                atBottom = true
                scrollEpoch++
                bump()
              }),
            }),
          ])
        : null,
      composer(view),
    ])
  }

  function pageControls(total: number, limit: number, initial: number, update: (n: number) => void) {
    if (total <= initial) return null
    return ui.row({ w: "full", justify: "center", gap: 6 }, [
      total > limit ? ui.button({
        text: `再显示 ${Math.min(10, total - limit)} 条`, size: "small", variant: "outline",
        onPress: () => { update(limit + 10); bump() },
      }) : null,
      limit > initial ? ui.button({
        text: "收起", size: "small", variant: "ghost", onPress: () => { update(initial); bump() },
      }) : null,
    ])
  }

  function membersTab(view: Any) {
    const members = state?.members ?? []
    const busyIds = new Set(members.map((m: Any) => m.sessionId ?? m.agent?.sessionId))
    let sessions: Any[] = []
    try {
      sessions = Sessions.List() ?? []
    } catch {
      sessions = []
    }
    const allCandidates = sessions.filter((s: Any) => s && !busyIds.has(s.id))
    const query = candidateSearch.Text().trim().toLowerCase()
    const matches = query ? allCandidates.filter((s: Any) =>
      [s.title, s.id, s.directory ?? s.location?.directory].some(value => String(value ?? "").toLowerCase().includes(query))
    ) : allCandidates
    const candidates = matches.slice(0, candidateLimit)

    const joinDrop = ui.dropZone(
      {
        group: "rooms-candidates",
        w: "full",
        minH: 32,
        onDragOver: view.Handler(() => {}),
        onDrop: view.Handler((ev: Any) => {
          const sid = ev.data
          if (!sid) return
          const s = sessions.find((x: Any) => x.id === sid)
          void addMember(sid, "worker", s?.title, s?.directory ?? s?.location?.directory)
        }),
      },
      [
        ui.box(
          { w: "full", h: 32, px: 8, py: 4, radius: 6, fill: "surface-2", border: "border-weak", borderWidth: 1, align: "center", justify: "center" },
          [ui.text("拖入会话以加入房间", { size: 11, color: "text-weak" })],
        ),
      ],
    )

    const room = state?.room
    return ui.col({ w: "full", grow: 1, minH: 0, gap: 10, scrollY: true, pr: 2 }, [
      room?.mode === "managed"
        ? ui.col({ w: "full", gap: 4, px: 8, py: 6, radius: 6, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
            ui.row({ gap: 6, align: "center", w: "full" }, [
              ui.text("管理模式", { size: 11, weight: "semibold", color: "text-weak", grow: 1 }),
              confirmExitManaged
                ? null
                : ui.button({
                    key: "exit-managed",
                    text: "退出管理",
                    size: "small",
                    variant: "outline",
                    help: "取消所有 Manager 的管理权限并退回自由模式",
                    onPress: () => { confirmExitManaged = true; confirmDemoteId = ""; confirmRemoveId = ""; bump() },
                  }),
            ]),
            confirmExitManaged
              ? ui.col({ w: "full", gap: 4 }, [
                  ui.text("退出后所有 Manager 降为 Worker，房间变为自由模式；进行中的任务、普通待决策和未投递唤醒会被取消，待玩家测试保留，历史记录保留。", { size: 10, color: "text-weak", wrap: true }),
                  ui.row({ gap: 6, align: "center", w: "full" }, [
                    ui.button({ text: "取消", size: "small", variant: "ghost", onPress: () => { confirmExitManaged = false; bump() } }),
                    ui.button({
                      text: "确认退出管理",
                      size: "small",
                      variant: "outline",
                      disabled: busy,
                      onPress: view.Handler(() => exitManagedMode()),
                    }),
                  ]),
                ])
              : null,
          ])
        : null,
      ui.text(`房间成员 · ${members.length} 人`, { size: 11, weight: "semibold", color: "text-weak" }),
      ...members.map((m: Any) => {
        const st = memberStatus(m)
        const roleLabel = m.role === "manager" ? "Manager" : m.role === "worker" ? "Worker" : "Observer"
        return ui.col({ key: `member-${m.id}`, w: "full", gap: 4, px: 8, py: 6, radius: 6, fill: "surface-2" }, [
          ui.row({ gap: 8, align: "start", w: "full" }, [
            ui.box(
              {
                key: `avm-${m.id}`,
                w: 24,
                h: 24,
                minW: 24,
                minH: 24,
                radius: 12,
                fill: "surface-3",
                align: "center",
                justify: "center",
                cursor: "pointer",
                help: "点击打开会话",
                onPress: view.Handler(() => openSession(m.agent?.sessionId)),
              },
              [ui.text(String(m.name ?? "?").slice(0, 1), { size: 11, weight: "bold", color: "text-strong" })],
            ),
            ui.col({ gap: 2, grow: 1, minW: 0 }, [
              ui.row({ gap: 5, align: "center", w: "full" }, [
                ui.box({ cursor: "pointer", help: `打开会话 · ${workspaceName(m.agent?.directory)}`, onPress: view.Handler(() => openSession(m.agent?.sessionId)) }, [
                  ui.text(m.name, { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
                ]),
                ui.text(roleLabel, { size: 10, color: m.role === "manager" ? "accent" : "text-weak" }),
                ui.spacer(),
                ui.text("●", { size: 9, color: st.busy ? "status-success" : "text-weaker" }),
                ui.text(st.label, { size: 10, color: st.color }),
              ]),
              ui.text(workspaceName(m.agent?.directory), { size: 11, color: "text-weak", truncate: true, help: m.agent?.directory ?? "未记录工作区" }),
              st.detail && st.detail !== "等待任务" ? ui.text(st.detail, { size: 11, color: "text-weak", wrap: true, maxLines: 2, help: st.detail }) : null,
              ui.row({ key: `mact-${m.id}`, gap: 6, align: "center", w: "full" }, [
                m.role !== "manager"
                  ? ui.button({
                      key: `promote-${m.id}`,
                      text: "设为 Manager",
                      size: "small",
                      variant: "outline",
                      onPress: view.Handler(() => makeManager(m.id)),
                    })
                  : ui.button({
                      key: `demote-${m.id}`,
                      text: confirmDemoteId === m.id ? "确认取消管理权" : "取消管理权",
                      size: "small",
                      variant: "outline",
                      help: "当前只有一个 Manager；取消后所有成员失去管理权限，房间退回自由模式",
                      onPress: () => {
                        if (confirmDemoteId === m.id) {
                          void exitManagedMode()
                        } else {
                          confirmDemoteId = m.id
                          confirmExitManaged = false
                          confirmRemoveId = ""
                          bump()
                        }
                      },
                    }),
                ui.button({
                  key: `remove-${m.id}`,
                  text: confirmRemoveId === m.id ? "确认移出 Manager" : "移出",
                  size: "small",
                  variant: "outline",
                  help:
                    m.role === "manager"
                      ? "移出当前 Manager 会退出管理模式并退回自由模式，进行中的任务与普通待决策会被取消"
                      : "把该成员移出房间",
                  onPress: view.Handler(() => {
                    if (m.role === "manager" && confirmRemoveId !== m.id) {
                      confirmRemoveId = m.id
                      confirmDemoteId = ""
                      confirmExitManaged = false
                      bump()
                      return
                    }
                    confirmRemoveId = ""
                    void removeMember(m.id)
                  }),
                }),
              ]),
            ]),
          ]),
        ])
      }),
      ui.divider(),
      ui.row({ w: "full", align: "center", gap: 6 }, [
        ui.text("可加入会话", { size: 13, weight: "semibold", grow: 1 }),
        ui.badge({ text: query ? `${matches.length} / ${allCandidates.length}` : String(allCandidates.length), variant: "neutral" }),
      ]),
      query || allCandidates.length > 5 ? ui.field({
        key: "candidate-search", editor: candidateSearch, placeholder: "搜索会话名称、工作区或 ID", w: "full", size: "small",
      }) : null,
      joinDrop,
      ...candidates.map((s: Any) =>
        ui.col({ key: `cand-${s.id}`, w: "full", gap: 2, px: 8, py: 6, radius: 6, fill: "surface-2" }, [
          ui.row({ gap: 8, align: "center", w: "full" }, [
            ui.dragItem({ key: `cdrag-${s.id}`, group: "rooms-candidates", data: s.id, grow: 1 }, [
              ui.col({ w: "full", gap: 1, minW: 0 }, [
                ui.box({ cursor: "pointer", help: "点击打开会话", onPress: view.Handler(() => openSession(s.id)) }, [
                  ui.text(s.title || s.id, { size: 12, weight: "semibold", truncate: true }),
                ]),
                ui.text(workspaceName(s.directory), { size: 10, color: "text-weak", truncate: true, help: s.directory ?? "未记录工作区" }),
              ]),
            ]),
            ui.button({
              key: `join-${s.id}`,
              text: "＋ 加入",
              size: "small",
              variant: "outline",
              minW: 56,
              onPress: view.Handler(() => addMember(s.id, "worker", s.title, s.directory ?? s.location?.directory)),
            }),
          ]),
        ]),
      ),
      candidates.length === 0 ? ui.text(query ? "没有匹配的会话" : "没有其他可加入的会话", { size: 11, color: "text-weak" }) : null,
      pageControls(matches.length, candidateLimit, 5, n => { candidateLimit = n }),
    ])
  }

  function decisionsTab(view: Any) {
    const decisions = state?.decisions ?? []
    const members = state?.members ?? []
    const nameOf = (id: string) => members.find((m: Any) => m.id === id)?.name ?? id?.slice?.(0, 10) ?? "system"
    const pending = decisions.filter((d: Any) => d.state === "pending")
    const focusIndex = pending.findIndex((d: Any) => d.id === focusedDecision)
    const focused = focusIndex >= 0 ? pending.splice(focusIndex, 1)[0] : null
    const resolved = decisions.filter((d: Any) => d.state !== "pending")
    const stage = state?.stage
    const lastCheck = (state?.stageChecks ?? [])[0] ?? null
    const optionNeedsNote = (d: Any, o: Any) => {
      if (o.id === d.recommendedOptionId || o.recommended) return false
      const id = String(o.id ?? "").toLowerCase()
      const label = String(o.label ?? "")
      if (/^(fail|rework|reject|decline|deny|no)$/.test(id)) return true
      if (d.category === "stage_acceptance" && id === "rework") return true
      if (d.category === "player_test" && id === "fail") return true
      return /有问题|不通过|失败|拒绝|驳回|修改后|继续修改|重新修改/.test(label)
    }
    const noteInput = (d: Any, kind: string, optionId?: string) =>
      ui.col(
        {
          key: `note-${d.id}-${optionId ?? "reject"}`,
          w: "full",
          gap: 4,
          px: 8,
          py: 6,
          radius: 6,
          fill: "surface-2",
          border: "border-weak",
          borderWidth: 1,
        },
        [
          ui.text(kind === "reject" ? "拒绝说明 / 建议（可选）" : "你的建议 / 问题说明（可选）", { size: 11, color: "text-weak" }),
          ui.field({
            key: `dec-note-${d.id}-${optionId ?? "reject"}`,
            editor: decisionNoteEditor,
            placeholder: "写下你希望怎么改、哪里有问题……",
            multiline: true,
            w: "full",
            onSubmit: view.Handler(() => {
              void submitDecisionNote(d.id, kind, optionId)
            }),
          }),
          ui.row({ gap: 6, align: "center", w: "full" }, [
            ui.button({
              key: `note-cancel-${d.id}-${optionId ?? "reject"}`,
              text: "取消",
              size: "small",
              variant: "ghost",
              onPress: () => {
                decisionNoteKey = ""
                bump()
              },
            }),
            ui.spacer(),
            ui.button({
              key: `note-submit-${d.id}-${optionId ?? "reject"}`,
              text: kind === "reject" ? "确认拒绝" : "提交建议",
              size: "small",
              variant: "primary",
              disabled: busy,
              onPress: view.Handler(() => submitDecisionNote(d.id, kind, optionId)),
            }),
          ]),
        ],
      )
    const stageLabel = (s: string) =>
      s === "planning" ? "阶段规划中"
        : s === "executing" ? "阶段执行中"
          : s === "reviewing" ? "阶段审核中"
            : s === "verifying" ? "阶段检查中"
              : s === "awaiting_acceptance" ? "阶段待验收"
                : s === "accepted" ? "阶段已验收"
                  : s === "cancelled" ? "阶段已取消"
                    : s
    const stageCard = stage
      ? ui.col(
          {
            key: "stage-card",
            w: "full",
            gap: 5,
            px: 10,
            py: 8,
            radius: 8,
            fill: "surface-1",
            border: stage.state === "awaiting_acceptance" ? "status-warning" : "border-weak",
            borderWidth: 1,
          },
          [
            ui.row({ gap: 6, align: "center", w: "full" }, [
              ui.badge({
                text: stageLabel(stage.state),
                variant: stage.state === "awaiting_acceptance" ? "warning" : stage.state === "accepted" ? "success" : stage.state === "cancelled" ? "neutral" : "accent",
              }),
              ui.text(stage.goal, { size: 12, weight: "semibold", grow: 1, truncate: true, help: stage.goal }),
              ui.text(`第 ${stage.iteration}/${stage.maxIterations} 轮`, { size: 10, color: "text-weak" }),
            ]),
            stage.criteria?.length
              ? ui.text(
                  stage.criteria.map((c: Any) => `${c.required === false ? "○" : "●"} ${c.description}`).join("   "),
                  {
                    size: 10,
                    color: "text-weak",
                    wrap: true,
                    maxLines: 3,
                    help: stage.criteria.map((c: Any) => `${c.id}: ${c.description}${c.required === false ? "（可选）" : ""}`).join("\n"),
                  },
                )
              : ui.text("尚未提交验收标准（等待 Manager 调用 room_stage_plan）", { size: 10, color: "text-weak" }),
            lastCheck
              ? ui.text(
                  `最近检查：${lastCheck.verdict === "pass" ? "通过" : lastCheck.verdict === "fail" ? "未通过" : "阻塞"}` +
                    (lastCheck.remainingIssues?.length ? ` · ${lastCheck.remainingIssues.slice(0, 2).join("；")}` : "") +
                    (lastCheck.testedRevision ? ` · 版本 ${lastCheck.testedRevision}` : ""),
                  {
                    size: 10,
                    color: "text-weak",
                    wrap: true,
                    maxLines: 2,
                    help: `${lastCheck.integrationSummary ?? ""}\n${(lastCheck.remainingIssues ?? []).join("\n")}`,
                  },
                )
              : null,
            stage.autoPaused
              ? ui.row({ gap: 6, align: "center", w: "full" }, [
                  ui.text("自动推进已暂停", { size: 11, color: "status-warning", grow: 1 }),
                  ui.button({
                    key: "resume-stage",
                    text: "继续自动推进",
                    size: "small",
                    variant: "outline",
                    disabled: busy,
                    onPress: view.Handler(() => resumeStage()),
                  }),
                ])
              : null,
          ],
        )
      : null
    const card = (d: Any) => {
      const isPending = d.state === "pending"
      const isTest = d.category === "player_test"
      const isStageAcceptance = d.category === "stage_acceptance"
      const test = isTest ? d.test : null
      const expanded = isPending ? expandedDecision === d.id || isTest || isStageAcceptance : expandedDecision === d.id
      const launch = test?.launch
      const terminal = testTerminals[d.id]
      const resolution = d.resolution ?? null
      const options = d.options ?? []
      const selectedOption = resolution?.selectedOptionId
        ? options.find((o: Any) => o.id === resolution.selectedOptionId)
        : null
      const choiceText = !isPending
        ? d.state === "cancelled"
          ? "已取消（未选择）"
          : selectedOption?.label ??
            (resolution?.kind === "reject"
              ? "拒绝"
              : resolution?.kind === "new_instruction"
                ? "新指示"
                : d.state === "approved"
                  ? "同意"
                  : "已拒绝")
        : ""
      const stageRework = isStageAcceptance && (selectedOption?.id === "rework" || d.state === "rejected")

      const testBody = test
        ? ui.col({ w: "full", gap: 5 }, [
            test.objective ? ui.text(`目标：${test.objective}`, { size: 12, wrap: true }) : null,
            (test.preparation ?? []).length
              ? ui.col({ gap: 1, w: "full" }, [
                  ui.text("准备", { size: 11, weight: "semibold", color: "text-weak" }),
                  ...test.preparation.map((s: string, i: number) => ui.text(`· ${s}`, { size: 11, color: "text-weak", wrap: true })),
                ])
              : null,
            (test.steps ?? []).length
              ? ui.col({ gap: 1, w: "full" }, [
                  ui.text("步骤", { size: 11, weight: "semibold", color: "text-weak" }),
                  ...test.steps.map((s: string, i: number) => ui.text(`${i + 1}. ${s}`, { size: 12, wrap: true })),
                ])
              : null,
            (test.expected ?? []).length
              ? ui.col({ gap: 1, w: "full" }, [
                  ui.text("预期", { size: 11, weight: "semibold", color: "text-weak" }),
                  ...test.expected.map((s: string) => ui.text(`· ${s}`, { size: 11, color: "text-weak", wrap: true })),
                ])
              : null,
            launch
              ? ui.col({ gap: 4, w: "full" }, [
                  ui.box({ w: "full", px: 8, py: 6, radius: 6, fill: "surface-2", gap: 3 }, [
                    ui.text(launch.value, { size: 11, mono: true, selectable: true, wrap: true }),
                    launch.kind === "command"
                      ? ui.text(`工作目录：${launch.cwd || currentWorkspace()}`, { size: 10, color: "text-weak", truncate: true })
                      : null,
                  ]),
                  isPending
                    ? ui.row({ gap: 6, align: "center", w: "full" }, [
                        launch.kind === "url"
                          ? ui.button({ text: "打开链接", size: "small", variant: "primary", onPress: view.Handler(() => startTest(d)) })
                          : launch.kind === "file"
                            ? ui.button({ text: "打开文件", size: "small", variant: "primary", onPress: view.Handler(() => startTest(d)) })
                            : ui.button({
                                text: terminal ? "重新运行" : "开始测试",
                                size: "small",
                                variant: "primary",
                                onPress: view.Handler(() => startTest(d)),
                              }),
                        ui.button({ text: "复制", size: "small", variant: "ghost", onPress: view.Handler(() => copyTestLaunch(launch.value)) }),
                        terminal ? ui.button({ text: "关闭终端", size: "small", variant: "ghost", onPress: view.Handler(() => closeTest(d)) }) : null,
                      ])
                    : null,
                ])
              : null,
            testExits[d.id] !== undefined
              ? ui.text(`测试进程已退出（code ${testExits[d.id]}）`, { size: 11, color: "text-weak" })
              : null,
            terminal
              ? ui.box({ w: "full", h: 220, radius: 6, clip: 6, border: "border-weak", borderWidth: 1 }, [
                  ui.terminalSurface({ session: terminal, w: "full", h: 220 }),
                ])
              : null,
          ])
        : null

      return ui.col({ key: `dec-${d.id}`, w: "full", gap: 6, px: 10, py: 8, radius: 8, fill: "surface-1", border: isPending && isTest ? "status-warning" : "border-weak", borderWidth: 1 }, [
        ui.row({ gap: 6, align: "center", w: "full" }, [
          ui.text(d.title, { size: 13, weight: "semibold", grow: 1, wrap: true }),
          ui.badge({
            text: isPending
              ? isStageAcceptance
                ? "待阶段验收"
                : isTest
                  ? "待玩家测试"
                  : "待决策"
              : isStageAcceptance
                ? stageRework
                  ? "要求修改"
                  : d.state === "approved"
                    ? "已验收"
                    : d.state === "cancelled"
                      ? "已取消"
                      : d.state
                : d.state === "approved"
                  ? "已处理"
                  : d.state === "rejected"
                    ? "已拒绝"
                    : d.state === "cancelled"
                      ? "已取消"
                      : d.state,
            variant: isPending ? "warning" : "neutral",
          }),
          ui.badge({ text: isStageAcceptance ? "阶段验收" : isTest ? "玩家测试" : d.category, variant: "subtle" }),
        ]),
        ui.text(
          `由 ${nameOf(d.submittedByManagerId)} 提交${(d.taskIds ?? []).length ? ` · 关联 ${d.taskIds.length} 个任务` : ""}${d.blockingScope === "room" ? " · 阻塞房间调度" : ""}`,
          { size: 11, color: "text-weak" },
        ),
        !isPending
          ? ui.col({ w: "full", gap: 2 }, [
              ui.text(`你的选择：${choiceText}`, { size: 12, weight: "semibold", color: "text-base", wrap: true }),
              resolution?.instruction
                ? ui.text(`你的建议：${resolution.instruction}`, { size: 11, color: "text-base", wrap: true })
                : null,
            ])
          : null,
        expanded
          ? isTest && test
            ? testBody
            : ui.col({ gap: 6, w: "full" }, [
                ui.text(d.summary, { size: 12, wrap: true }),
                ui.text(`为什么需要你：${d.reasonForEscalation}`, { size: 11, color: "text-weak", wrap: true }),
                d.impactIfDeferred ? ui.text(`暂不处理：${d.impactIfDeferred}`, { size: 11, color: "text-weak", wrap: true }) : null,
              ])
          : null,
        expanded
          ? ui.col({ gap: 6, w: "full" }, options.map((o: Any) => {
              const rec = o.id === d.recommendedOptionId || o.recommended
              const picked = !isPending && resolution?.selectedOptionId === o.id
              const needsNote = isPending && optionNeedsNote(d, o)
              const noteKey = `${d.id}:${o.id}`
              const row = ui.row(
                {
                  key: `opt-${d.id}-${o.id}`,
                  w: "full",
                  gap: 8,
                  align: "center",
                  px: 8,
                  py: 6,
                  radius: 6,
                  fill: picked ? "accent-subtle" : "surface-2",
                  border: picked ? "accent" : "border-weak",
                  borderWidth: 1,
                },
                [
                  ui.col({ gap: 2, grow: 1 }, [
                    ui.row({ gap: 6, align: "center" }, [
                      ui.text(o.label, { size: 12, weight: "semibold" }),
                      rec ? ui.badge({ text: isTest ? "推荐" : "Manager 推荐", variant: "success" }) : null,
                      picked ? ui.badge({ text: "你的选择", variant: "accent" }) : null,
                    ]),
                    ui.text(o.description, { size: 11, color: "text-weak", wrap: true }),
                  ]),
                  isPending
                    ? ui.button({
                        key: `opt-btn-${d.id}-${o.id}`,
                        text: needsNote ? "填写建议" : isTest ? "确定" : "选这个",
                        size: "small",
                        variant: rec ? "primary" : "outline",
                        onPress: view.Handler(() => {
                          if (needsNote) {
                            openDecisionNote(noteKey)
                            return
                          }
                          void resolveDecision(d.id, "select_option", o.id)
                        }),
                      })
                    : null,
                ],
              )
              return decisionNoteKey === noteKey
                ? ui.col({ key: `optwrap-${d.id}-${o.id}`, w: "full", gap: 4 }, [row, noteInput(d, "select_option", o.id)])
                : row
            }))
          : null,
        ui.row({ gap: 6, align: "center", w: "full" }, [
          !isPending
            ? ui.button({
                text: expanded ? "收起" : "展开详情",
                size: "small",
                variant: "outline",
                onPress: () => { expandedDecision = expanded ? "" : d.id; bump() },
              })
            : !expanded
              ? ui.button({ text: "展开选项", size: "small", variant: "outline", onPress: () => { expandedDecision = d.id; bump() } })
              : null,
          isPending && d.recommendedOptionId && !isTest
            ? ui.button({ text: isStageAcceptance ? "按推荐验收" : "按推荐继续", size: "small", variant: "primary", onPress: view.Handler(() => resolveDecision(d.id, "continue")) })
            : null,
          isPending && !isTest && !isStageAcceptance
            ? ui.button({
                text: "拒绝",
                size: "small",
                variant: "outline",
                onPress: () => openDecisionNote(`${d.id}:__reject__`),
              })
            : null,
          ui.spacer(),
          ui.text(d.createdAt ? new Date(d.createdAt).toLocaleString("zh-CN") : "", { size: 10, color: "text-weak" }),
        ]),
        isPending && decisionNoteKey === `${d.id}:__reject__` ? noteInput(d, "reject") : null,
      ])
    }
    return ui.col({ key: `decisions-${focused?.id ?? "all"}`, w: "full", grow: 1, minH: 0, gap: 8, scrollY: true }, [
      focused ? card(focused) : null,
      stageCard,
      !focused && !pending.length ? ui.text("当前房间暂无待处理事项", { size: 12, color: "text-weak" }) : null,
      ...pending.map(card),
      resolved.length ? ui.text(`已处理 · ${resolved.length}`, { size: 12, weight: "semibold", color: "text-weak" }) : null,
      ...resolved.slice(0, historyLimit).map(card),
      pageControls(resolved.length, historyLimit, 10, n => { historyLimit = n }),
    ])
  }

  function decisionKind(d: Any) {
    return d.category === "player_test" ? "玩家测试" : d.category === "stage_acceptance" ? "阶段验收" : "待决策"
  }

  function inbox(view: Any, pending: Any[]) {
    const groups = new Map<string, Any[]>()
    const rooms = new Map<string, string>((overview.rooms ?? []).map((room: Any) => [room.id, room.name]))
    for (const item of pending) {
      const group = groups.get(item.roomId) ?? []
      group.push(item)
      groups.set(item.roomId, group)
    }
    return ui.col({ key: "inbox", w: "full", grow: 1, minH: 0, gap: 10, scrollY: true }, [
      ...Array.from(groups, ([roomId, items]) =>
        ui.col({ key: `inbox-${roomId}`, w: "full", gap: 8, px: 10, py: 10, radius: 10, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [
          ui.row({ w: "full", align: "center", gap: 6 }, [
            ui.text(rooms.get(roomId) || roomId, { size: 14, weight: "semibold", grow: 1, truncate: true }),
            ui.badge({ text: `${items.length} 待处理`, variant: "warning" }),
          ]),
          ...items.map(d => ui.box({
            key: `inbox-item-${d.id}`, w: "full", px: 9, py: 8, radius: 7, fill: "surface-2", cursor: "pointer",
            help: d.title, onPress: view.Handler(() => selectRoom(roomId, "decisions", d.id)),
          }, [
            ui.row({ w: "full", align: "center", gap: 8 }, [
              ui.col({ grow: 1, minW: 0, gap: 3 }, [
                ui.text(decisionKind(d), { size: 11, color: "status-warning" }),
                ui.text(d.test?.objective || d.title, { size: 13, weight: "semibold", wrap: true, maxLines: 2 }),
              ]),
              ui.text("查看 ›", { size: 11, color: "text-weak" }),
            ]),
          ])),
        ])
      ),
    ])
  }

  function roomMenu(view: Any) {
    const room = state?.room
    const run = state?.run
    const directories = Array.from(
      new Set((state?.members ?? []).map((m: Any) => m.agent?.directory).filter((d: Any) => typeof d === "string" && d.length > 0) as string[]),
    )
    const autoOn = run?.state === "running" || run?.state === "budget_exhausted"
    const waiting = run?.state === "waiting_decision"
    const autoLabel = !run ? "自动唤醒：关" : autoOn ? "自动唤醒：开" : waiting ? "待你决策" : "自动唤醒：关"
    const autoHelp = !run
      ? "开启自动唤醒（开始本轮运行）"
      : autoOn
        ? "关闭自动唤醒（暂停新的自动唤醒和任务指派）"
        : waiting
          ? "请先在「待决策」页处理待决事项"
          : "开启自动唤醒（恢复运行）"
    const autoPress = !run
      ? () => startRun()
      : autoOn
        ? () => controlRun("pauseRun", { emergency: false })
        : waiting
          ? undefined
          : () => controlRun("resumeRun")
    return ui.col({ gap: 6, w: "full", fill: "surface-1", radius: 8, px: 8, py: 8 }, [
      ui.row({ gap: 4, w: "full", align: "center", wrap: true }, [
        room ? ui.button({ key: "menu-members", text: "成员", size: "small", variant: "ghost", onPress: () => navigate("members") }) : null,
        room ? ui.button({ key: "tab-decisions", text: "决策与验收", size: "small", variant: "ghost", onPress: () => navigate("decisions") }) : null,
        ui.button({ text: "新建房间", size: "small", variant: "ghost", onPress: () => { showMenu = false; showNewRoom = true; bump() } }),
        ui.button({ text: "刷新", size: "small", variant: "ghost", onPress: view.Handler(() => { showMenu = false; bump(); return refresh() }) }),
      ]),
      room ? ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
        ui.text(room.mode === "managed" ? "管理模式" : "自由模式", { color: "text-weak", size: 11, grow: 1 }),
        directories.length > 1
          ? ui.text(`⚠ ${directories.length} 个工作区`, { size: 10, color: "status-warning", help: directories.join("\n") })
          : null,
        ui.button({
          text: autoLabel,
          size: "small",
          variant: autoOn ? "primary" : "outline",
          disabled: waiting,
          help: autoHelp,
          onPress: autoPress ? view.Handler(autoPress) : undefined,
        }),
      ]) : null,
    ])
  }

  function pendingBar(view: Any, items: Any[]) {
    if (!items.length || showRoomList || showNewRoom || showMenu) return null
    const first = items.find(item => item.roomId === selectedRoomId) ?? items[0]
    if (tab === "decisions" && items.every(item => item.roomId === selectedRoomId)) return null
    return ui.box({
      key: "toggle-inbox", w: "full", cursor: "pointer", help: "查看全部待处理事项",
      onPress: view.Handler(() => {
        if (items.length === 1) return selectRoom(first.roomId, "decisions", first.id)
        showInbox = true
        showTargets = false
        bump()
      }),
    }, [
      ui.row({ w: "full", align: "center", gap: 8, px: 4, py: 3 }, [
        ui.text(`${items.length} 项待处理`, { size: 12, weight: "semibold", color: "status-warning" }),
        ui.text(first.test?.objective || first.title, { size: 12, color: "text-weak", grow: 1, truncate: true }),
        ui.text("›", { size: 14, color: "text-weak" }),
      ]),
    ])
  }

  function mainArea(view: Any) {
    if (!selectedRoomId) {
      return ui.col({ grow: 1, gap: 8, px: 16, py: 16, align: "center", justify: "center" }, [
        ui.text("开始协作", { size: 16, weight: "semibold" }),
        ui.text("进入房间后，添加会话即可开始群聊。", { size: 12, color: "text-weak", wrap: true }),
        !showNewRoom && !showRoomList && !showMenu ? ui.button({
          text: overview.rooms?.length ? "选择房间" : "创建第一个房间",
          variant: "primary", size: "small",
          onPress: () => { showRoomList = !!overview.rooms?.length; showNewRoom = !showRoomList; bump() },
        }) : null,
      ])
    }
    if (!state) return ui.row({ grow: 1, align: "center", justify: "center", gap: 8 }, [ui.loader(), ui.text("加载房间状态…", { size: 12, color: "text-weak" })])
    return ui.col({ grow: 1, minH: 0, w: "full" }, [
      tab === "chat" ? chatTab(view) : tab === "members" ? membersTab(view) : decisionsTab(view),
    ])
  }

  ctx.AddPanel({
    id: "rooms",
    title: "Rooms",
    description: "多会话群聊、分层管理与待决策收件箱",
    width: 380,
    render: (view: Any, props: Any) => {
      currentDirectory = props.directory ?? ""
      const version = [
        changed.Version(),
        roomNameEditor.Version(),
        roomSearchEditor.Version(),
        messageEditor.Version(),
        decisionNoteEditor.Version(),
        candidateSearch.Version(),
        props.sessionId,
        currentDirectory,
      ].join("|")
      statuses.clear()
      const pendingAll: Any[] = overview?.pendingDecisions ?? []
      return view.Memo("rooms-panel", version, () =>
        ui.col({ w: "full", h: "full", minH: 0, align: "center", pad: 10, fill: "bg-base" }, [
          ui.col({ w: "full", maxW: 620, grow: 1, minH: 0, gap: 8 }, [
            showInbox ? ui.row({ w: "full", gap: 8, align: "center" }, [
              ui.button({ key: "close-inbox", text: "‹ 返回房间", size: "small", variant: "ghost", onPress: () => { showInbox = false; bump() } }),
              ui.text(`全部待处理 · ${pendingAll.length}`, { size: 14, weight: "semibold" }),
            ]) : roomBar(view),
            errorBanner(),
            showInbox ? null : pendingBar(view, pendingAll),
            ui.divider(),
            showInbox ? inbox(view, pendingAll) : mainArea(view),
          ]),
        ]),
      )
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "Rooms: 打开群聊面板",
    description: "打开 opencode-rooms 群聊与待决策面板",
    slash: { name: "rooms" },
    run: () => Layout.OpenPanel("rooms"),
  })

  ctx.AddMenuItem({
    id: "add-to-room-current",
    menu: "session.row",
    title: "Rooms: 加入当前选中的房间",
    when: () => !!selectedRoomId,
    run: (sessionId: string) => {
      const s = Sessions.Get(sessionId)
      return addMember(sessionId, "worker", s?.title, s?.directory)
    },
  })

  void Sessions.Changed.Connect(() => {
    bump()
  })

  void refresh()

  // Background refresh so new messages, test requests and decisions show up even
  // when the Rooms panel is closed, and trigger toast/desktop notifications.
  let lastBusySig = ""
  task.spawn(async () => {
    while (!task.signal.aborted) {
      await task.wait(2.5)
      if (task.signal.aborted) break
      await refresh()
      let busySig = ""
      try {
        busySig = (state?.members ?? []).map((m: Any) => `${m.id}:${Sessions.Get(m.agent?.sessionId)?.busy ? 1 : 0}`).join(",")
      } catch {}
      if (busySig !== lastBusySig) {
        lastBusySig = busySig
        bump()
      }
    }
  })
})
