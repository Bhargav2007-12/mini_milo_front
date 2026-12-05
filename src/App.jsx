import { useEffect, useRef, useState } from "react";

// Backend address. Unset VITE_API_BASE_URL keeps local development on port 8000.
// Production must set it to the Render HTTPS URL. The WebSocket scheme follows it.
const API_BASE = (import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000")
  .trim()
  .replace(/\/+$/, "");
const WS_BASE = API_BASE.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");

// Must match EXCHANGE_LIMIT in backend/main.py.
const EXCHANGE_LIMIT = 10;

const SUGGESTIONS = [
  "Why do I keep fighting with my partners?",
  "Help me improve my dating bio.",
];

function App() {
  const [profiles, setProfiles] = useState([]);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [messages, setMessages] = useState([]);
  const [draft, setDraft] = useState("");
  const [screen, setScreen] = useState("welcome");
  const [isSending, setIsSending] = useState(false);
  const [error, setError] = useState("");
  const [exchangesUsed, setExchangesUsed] = useState(0);
  const [sessionToOpen, setSessionToOpen] = useState("");
  const [isOpening, setIsOpening] = useState(false);
  const [copyNote, setCopyNote] = useState("");
  const chatEndRef = useRef(null);
  const sendingRef = useRef(false);
  const socketRef = useRef(null);
  const pendingReplyRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const reconnectAttemptsRef = useRef(0);
  const interruptedTurnRef = useRef(null);
  const sessionIdRef = useRef("");

  sessionIdRef.current = sessionId;

  const selectedProfile = profiles.find((profile) => profile.id === selectedProfileId);
  const limitReached = exchangesUsed >= EXCHANGE_LIMIT;

  useEffect(() => {
    loadProfiles();
  }, []);

  useEffect(() => {
    if (chatEndRef.current) {
      chatEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isSending]);

  // One socket per open chat. Switching sessions or leaving the chat closes it.
  useEffect(() => {
    if (screen !== "chat" || !sessionId) {
      closeChatSocket();
      return;
    }
    const ws = connectChatSocket(sessionId);
    return () => {
      if (socketRef.current === ws) {
        closeChatSocket();
      }
    };
  }, [screen, sessionId]);

  async function loadProfiles() {
    try {
      const response = await fetch(`${API_BASE}/profiles`);
      if (!response.ok) {
        throw new Error("Could not load profiles.");
      }
      const data = await response.json();
      setProfiles(data);
      setError("");
    } catch (loadError) {
      setError("Could not load profiles. Check that the backend is available and refresh.");
    }
  }

  async function requestNewSessionId(profileId) {
    const response = await fetch(`${API_BASE}/chat/${profileId}?create=1`);
    const data = await readJson(response);
    if (!response.ok || !data.session_id) {
      throw new Error(errorMessage(data, "Could not start a new chat."));
    }
    return data.session_id;
  }

  async function startChat() {
    if (!selectedProfileId) {
      setError("Choose a profile first.");
      return;
    }
    if (sendingRef.current) {
      return;
    }

    sendingRef.current = true;
    setError("");
    try {
      const newSessionId = await requestNewSessionId(selectedProfileId);
      setSessionId(newSessionId);
      setMessages([]);
      setDraft("");
      setExchangesUsed(0);
      setCopyNote("");
      setScreen("chat");
    } catch (startError) {
      const message = startError.message || "Could not start a new chat.";
      setError(
        message === "Failed to fetch"
          ? "Cannot reach the server. Make sure the backend is running."
          : message
      );
    } finally {
      sendingRef.current = false;
    }
  }

  async function newChat() {
    if (!selectedProfileId || sendingRef.current) {
      return;
    }

    sendingRef.current = true;
    setError("");
    try {
      const newSessionId = await requestNewSessionId(selectedProfileId);
      setSessionId(newSessionId);
      setMessages([]);
      setDraft("");
      setExchangesUsed(0);
      setCopyNote("");
    } catch (newChatError) {
      const message = newChatError.message || "Could not start a new chat.";
      setError(
        message === "Failed to fetch"
          ? "Cannot reach the server. Make sure the backend is running."
          : message
      );
    } finally {
      sendingRef.current = false;
    }
  }

  async function copySessionId() {
    try {
      await navigator.clipboard.writeText(sessionId);
      setCopyNote("Copied");
    } catch (copyError) {
      setError("Could not copy the session ID.");
    }
  }

  async function openExistingChat(event) {
    event.preventDefault();
    const cleanId = sessionToOpen.trim();
    if (!cleanId || sendingRef.current) {
      return;
    }
    if (!selectedProfileId) {
      setError("Choose a profile first, then open the chat.");
      return;
    }

    setIsOpening(true);
    setError("");
    try {
      const response = await fetch(`${API_BASE}/chat/${encodeURIComponent(cleanId)}`);
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(errorMessage(data, "Could not open that chat."));
      }

      // A saved chat belongs to one profile. Do not switch profiles quietly.
      if (data.profile_id && data.profile_id !== selectedProfileId) {
        const owner = profiles.find((profile) => profile.id === data.profile_id);
        const ownerName = owner ? owner.name : "another profile";
        throw new Error(
          "This conversation belongs to " + ownerName + ". Select that profile before opening it."
        );
      }

      // A session with no messages yet is still valid. It opens as an empty chat.
      const loaded = Array.isArray(data.messages) ? data.messages : [];

      // Keep the saved session. Do not create a new id here.
      const openedSessionId = (data.session_id || cleanId).trim();
      const userCount = loaded.filter((message) => message.role === "user").length;
      setSessionId(openedSessionId);
      setMessages(loaded);
      setDraft("");
      setExchangesUsed(userCount);
      interruptedTurnRef.current = null;
      setCopyNote("");
      setSessionToOpen("");
      setScreen("chat");
    } catch (openError) {
      const message = openError.message || "Could not open that chat.";
      setError(
        message === "Failed to fetch"
          ? "Cannot reach the server. Make sure the backend is running."
          : message
      );
    } finally {
      setIsOpening(false);
    }
  }

  function changeProfile() {
    setScreen("welcome");
    setMessages([]);
    setSessionId("");
    setDraft("");
    setExchangesUsed(0);
    setError("");
  }

  function failPending(ws, error) {
    const pending = pendingReplyRef.current;
    if (!pending || pending.socket !== ws) {
      return;
    }
    pendingReplyRef.current = null;
    pending.reject(error);
  }

  function clearReconnectTimer() {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }

  function closeChatSocket(resetReconnect = true) {
    clearReconnectTimer();
    if (resetReconnect) {
      reconnectAttemptsRef.current = 0;
      interruptedTurnRef.current = null;
    }
    const ws = socketRef.current;
    if (!ws) {
      return;
    }
    socketRef.current = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    failPending(ws, new Error("The connection closed before Milo could reply."));
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }

  function scheduleReconnect(nextSessionId) {
    if (
      reconnectTimerRef.current !== null ||
      sessionIdRef.current !== nextSessionId
    ) {
      return;
    }

    const attempt = reconnectAttemptsRef.current + 1;
    reconnectAttemptsRef.current = attempt;
    if (attempt > 3) {
      setError("Cannot reach the server. Send again after the backend is available.");
      return;
    }

    setError("Connection lost. Reconnecting...");
    const delay = Math.min(1000 * 2 ** (attempt - 1), 4000);
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null;
      if (sessionIdRef.current === nextSessionId) {
        connectChatSocket(nextSessionId);
      }
    }, delay);
  }

  function connectChatSocket(nextSessionId) {
    clearReconnectTimer();
    const current = socketRef.current;
    if (
      current &&
      current.sessionId === nextSessionId &&
      current.readyState !== WebSocket.CLOSING &&
      current.readyState !== WebSocket.CLOSED
    ) {
      return current;
    }

    closeChatSocket(false);

    const ws = new WebSocket(`${WS_BASE}/ws/chat/${encodeURIComponent(nextSessionId)}`);
    ws.sessionId = nextSessionId;
    socketRef.current = ws;

    ws.onopen = () => {
      if (socketRef.current === ws) {
        reconnectAttemptsRef.current = 0;
        const interrupted = interruptedTurnRef.current;
        if (interrupted && interrupted.sessionId === nextSessionId) {
          reconcileInterruptedTurn(interrupted);
        } else {
          setError("");
        }
      }
    };

    ws.onmessage = (event) => {
      let data = {};
      try {
        data = JSON.parse(event.data);
      } catch (parseError) {
        failPending(ws, new Error("Milo could not reply."));
        return;
      }
      const pending = pendingReplyRef.current;
      if (!pending || pending.socket !== ws) {
        return;
      }

      if (data.type === "chunk" && typeof data.content === "string") {
        if (!data.content) {
          return;
        }
        setMessages((current) =>
          current.map((message) =>
            message.id === pending.assistantMessageId
              ? { ...message, content: message.content + data.content }
              : message
          )
        );
        return;
      }

      pendingReplyRef.current = null;
      if (data.type === "done") {
        setMessages((current) =>
          current.map((message) =>
            message.id === pending.assistantMessageId
              ? { ...message, isStreaming: false }
              : message
          )
        );
        pending.resolve();
        return;
      }

      pending.reject(new Error(errorMessage(data, "Milo could not reply.")));
    };

    ws.onclose = () => {
      if (socketRef.current !== ws) {
        return;
      }
      socketRef.current = null;
      const pending = pendingReplyRef.current;
      const hadPending = Boolean(pending && pending.socket === ws);
      if (hadPending) {
        interruptedTurnRef.current = {
          sessionId: nextSessionId,
          message: pending.message,
          userCountBefore: pending.userCountBefore,
        };
      }
      failPending(
        ws,
        new Error("The connection closed before Milo could finish replying.")
      );
      if (sessionIdRef.current === nextSessionId) {
        scheduleReconnect(nextSessionId);
      }
      if (!hadPending && reconnectAttemptsRef.current > 3) {
        setError("Cannot reach the server. Make sure the backend is running.");
      }
    };

    return ws;
  }

  async function reconcileInterruptedTurn(interrupted) {
    try {
      const response = await fetch(
        `${API_BASE}/chat/${encodeURIComponent(interrupted.sessionId)}`
      );
      const data = await readJson(response);
      if (!response.ok || !Array.isArray(data.messages)) {
        throw new Error("Could not reload the chat.");
      }
      if (sessionIdRef.current !== interrupted.sessionId) {
        return;
      }

      const loaded = data.messages;
      const loadedUserCount = loaded.filter(
        (message) => message.role === "user"
      ).length;
      setMessages(loaded);
      setExchangesUsed(loadedUserCount);

      const replyWasSaved = loadedUserCount > interrupted.userCountBefore;
      if (replyWasSaved) {
        setDraft((current) =>
          current === interrupted.message ? "" : current
        );
      }

      interruptedTurnRef.current = null;
      setError("");
    } catch (reloadError) {
      if (sessionIdRef.current === interrupted.sessionId) {
        setError("Reconnected, but the interrupted chat could not be reloaded.");
      }
    }
  }

  async function sendMessage(text) {
    const cleanText = text.trim();
    if (!cleanText || sendingRef.current || limitReached) {
      return;
    }
    if (!sessionId) {
      setError("Choose a chat before sending a message.");
      return;
    }
    if (
      interruptedTurnRef.current &&
      interruptedTurnRef.current.sessionId === sessionId
    ) {
      setError("Wait for the interrupted chat to reload before sending again.");
      return;
    }

    const activeSession = sessionId;

    // A ref updates immediately, so a double click cannot send twice.
    sendingRef.current = true;
    setIsSending(true);
    setError("");
    setDraft("");
    const turnId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const userMessageId = `user-${turnId}`;
    const assistantMessageId = `milo-${turnId}`;
    setMessages((current) => [
      ...current,
      { id: userMessageId, role: "user", content: cleanText },
      {
        id: assistantMessageId,
        role: "assistant",
        content: "",
        isStreaming: true,
      },
    ]);

    try {
      const ws = connectChatSocket(activeSession);
      await waitUntilOpen(ws);
      if (sessionIdRef.current !== activeSession) {
        return;
      }

      await new Promise((resolve, reject) => {
        pendingReplyRef.current = {
          resolve,
          reject,
          socket: ws,
          userMessageId,
          assistantMessageId,
          message: cleanText,
          userCountBefore: exchangesUsed,
        };
        try {
          ws.send(
            JSON.stringify({
              profile_id: selectedProfileId,
              session_id: activeSession,
              message: cleanText,
            })
          );
        } catch (sendError) {
          pendingReplyRef.current = null;
          reject(sendError);
        }
      });

      if (sessionIdRef.current !== activeSession) {
        return;
      }

      setExchangesUsed((current) => current + 1);
    } catch (sendError) {
      if (sessionIdRef.current !== activeSession) {
        return;
      }
      setMessages((current) =>
        current.filter(
          (message) =>
            message.id !== userMessageId && message.id !== assistantMessageId
        )
      );
      setDraft(cleanText);
      const message = sendError.message || "Could not reach the server.";
      setError(
        message === "Failed to fetch"
          ? "Cannot reach the server. Make sure the backend is running."
          : message
      );
    } finally {
      sendingRef.current = false;
      setIsSending(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    sendMessage(draft);
  }

  async function clearChat() {
    if (!sessionId || sendingRef.current) {
      return;
    }

    setError("");
    try {
      const response = await fetch(`${API_BASE}/chat/${sessionId}`, {
        method: "DELETE",
      });
      const data = await readJson(response);
      if (!response.ok) {
        throw new Error(errorMessage(data, "Could not clear this chat."));
      }

      // Same session id, now empty, so it starts a fresh 10-message conversation.
      setMessages([]);
      setDraft("");
      setExchangesUsed(0);
      setCopyNote("");
    } catch (clearError) {
      setError(clearError.message || "Could not clear this chat.");
    }
  }

  if (screen === "welcome") {
    return (
      <main className="page">
        <section className="welcome">
          <p className="eyebrow">Mini Milo</p>
          <h1>A dating coach who actually reads the profile.</h1>
          <p className="intro">
            Pick a sample person. Milo uses their profile and conflict style
            in this chat. Each conversation remembers up to 10 of your messages.
          </p>

          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="profile-grid">
            {profiles.map((profile) => {
              const isSelected = profile.id === selectedProfileId;
              return (
                <button
                  key={profile.id}
                  type="button"
                  className={isSelected ? "profile-card selected" : "profile-card"}
                  onClick={() => {
                    setSelectedProfileId(profile.id);
                    setError("");
                  }}
                  aria-pressed={isSelected}
                >
                  <span className="profile-name">
                    {profile.name}, {profile.age}
                  </span>
                  <span className="profile-detail">
                    {profile.city} · {profile.work}
                  </span>
                  <span className="profile-label">Conflict style</span>
                  <span className="profile-detail">{profile.conflict_style}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="primary-button"
            onClick={startChat}
            disabled={!selectedProfileId}
          >
            Start Chat
          </button>

          <form className="open-chat" onSubmit={openExistingChat}>
            <input
              value={sessionToOpen}
              onChange={(event) => setSessionToOpen(event.target.value)}
              placeholder="Paste a session ID"
              aria-label="Existing session ID"
              disabled={isOpening}
            />
            <button type="submit" disabled={isOpening || !sessionToOpen.trim()}>
              {isOpening ? "Opening..." : "Open Chat"}
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <main className="chat-page">
      <header className="chat-header">
        <div>
          <p className="eyebrow">Chatting as</p>
          <h1>
            {selectedProfile ? selectedProfile.name : "Profile"}
            {selectedProfile ? <span>, {selectedProfile.age}</span> : null}
          </h1>
          <p className="count">
            {exchangesUsed} of {EXCHANGE_LIMIT} messages used
          </p>
          <p className="session-line">
            <span>Session ID</span>
            <code>{sessionId}</code>
            <button type="button" onClick={copySessionId}>
              {copyNote || "Copy"}
            </button>
          </p>
        </div>
        <div className="header-actions">
          <button type="button" onClick={newChat} disabled={isSending}>
            New Chat
          </button>
          <button type="button" onClick={changeProfile}>
            Change profile
          </button>
          <button type="button" onClick={clearChat}>
            Clear Chat
          </button>
        </div>
      </header>

      <p className="count">
        Note: A new session ID is saved as soon as you start a chat, even before you send a message. Clear Chat deletes the messages but keeps the same session ID.
      </p>

      <form className="open-chat" onSubmit={openExistingChat}>
        <input
          value={sessionToOpen}
          onChange={(event) => setSessionToOpen(event.target.value)}
          placeholder="Paste a session ID"
          aria-label="Existing session ID"
          disabled={isOpening || isSending}
        />
        <button type="submit" disabled={isOpening || isSending || !sessionToOpen.trim()}>
          {isOpening ? "Opening..." : "Open Chat"}
        </button>
      </form>

      <section className="messages" aria-live="polite">
        {messages.length === 0 ? (
          <div className="empty-chat">
            <p>Milo is here. Ask about a pattern, or ask for a better dating bio.</p>
            <div className="suggestions">
              {SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  onClick={() => sendMessage(suggestion)}
                  disabled={isSending}
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((message) => (
          <div
            key={message.id}
            className={message.role === "user" ? "message-row user" : "message-row assistant"}
          >
            <div className="bubble">
              <span className="who">{message.role === "user" ? "You" : "Milo"}</span>
              <p>
                {message.content ||
                  (message.isStreaming ? "Thinking..." : "Milo could not reply.")}
              </p>
            </div>
          </div>
        ))}
        <div ref={chatEndRef} />
      </section>

      {error ? (
        <p className="error composer-error" role="alert">
          {error}
        </p>
      ) : null}

      {limitReached ? (
        <p className="limit-note">
          This chat has reached 10 messages. Clear the chat to start again.
        </p>
      ) : (
        <form className="composer" onSubmit={handleSubmit}>
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                handleSubmit(event);
              }
            }}
            placeholder="Ask Milo about a pattern or a dating bio"
            rows={2}
            aria-label="Message"
            disabled={isSending}
          />
          <button type="submit" disabled={isSending || !draft.trim()}>
            Send
          </button>
        </form>
      )}
    </main>
  );
}

function waitUntilOpen(ws) {
  if (ws.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  if (ws.readyState !== WebSocket.CONNECTING) {
    return Promise.reject(
      new Error("Cannot reach the server. Make sure the backend is running.")
    );
  }

  return new Promise((resolve, reject) => {
    function finish(error) {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }
    function onOpen() {
      finish();
    }
    function onError() {
      finish(new Error("Cannot reach the server. Make sure the backend is running."));
    }
    function onClose() {
      finish(new Error("Cannot reach the server. Make sure the backend is running."));
    }
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch (parseError) {
    return {};
  }
}

function errorMessage(data, fallback) {
  if (!data) {
    return fallback;
  }
  if (typeof data.detail === "string") {
    return data.detail;
  }
  if (Array.isArray(data.detail) && data.detail[0] && data.detail[0].msg) {
    return data.detail[0].msg;
  }
  return fallback;
}

export default App;
