const state = {
  peerId: crypto.randomUUID(),
  roomId: "",
  name: "",
  joined: false,
  muted: false,
  latestEventId: 0,
  localStream: null,
  pollTimer: null,
  peers: new Map(),
  participants: new Map()
};

const elements = {
  entryForm: document.querySelector("#entryForm"),
  displayName: document.querySelector("#displayName"),
  roomCode: document.querySelector("#roomCode"),
  joinButton: document.querySelector("#joinButton"),
  copyInviteButton: document.querySelector("#copyInviteButton"),
  muteButton: document.querySelector("#muteButton"),
  leaveButton: document.querySelector("#leaveButton"),
  activeRoomCode: document.querySelector("#activeRoomCode"),
  participantCount: document.querySelector("#participantCount"),
  participantsList: document.querySelector("#participantsList"),
  statusMessage: document.querySelector("#statusMessage"),
  connectionBadge: document.querySelector("#connectionBadge")
};

const rtcConfig = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ]
};

function api(path, options = {}) {
  return fetch(path, {
    headers: {
      "Content-Type": "application/json"
    },
    ...options
  }).then(async (response) => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || "تعذر إكمال الطلب");
    }
    return data;
  });
}

function setStatus(message, tone = "idle") {
  elements.statusMessage.textContent = message;
  const tones = {
    idle: "غير متصل",
    loading: "جارٍ الاتصال",
    success: "متصل",
    error: "مشكلة"
  };
  elements.connectionBadge.textContent = tones[tone] || tones.idle;
}

function sanitizeRoomCode(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 10);
}

function updateButtons() {
  elements.copyInviteButton.disabled = !state.joined;
  elements.muteButton.disabled = !state.joined || !state.localStream;
  elements.leaveButton.disabled = !state.joined;
  elements.joinButton.disabled = false;
  elements.muteButton.textContent = state.muted ? "فتح الميكروفون" : "كتم الميكروفون";
}

function updateRoomDisplay() {
  elements.activeRoomCode.textContent = state.roomId || "-";
  elements.participantCount.textContent = String(state.participants.size);
}

function avatarSeed(name) {
  let total = 0;
  for (const char of name) {
    total += char.charCodeAt(0);
  }
  return total % 360;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderParticipants() {
  updateRoomDisplay();

  if (!state.participants.size) {
    elements.participantsList.innerHTML =
      '<div class="empty-state">لا يوجد أحد هنا بعد. عند دخولك ستظهر قائمتك الصوتية هنا.</div>';
    return;
  }

  const cards = [...state.participants.values()]
    .sort((left, right) => left.joinedAt - right.joinedAt)
    .map((participant) => {
      const isSelf = participant.peerId === state.peerId;
      const stateClass = participant.muted ? "participant-state is-muted" : "participant-state";
      const stateLabel = participant.muted ? "صامت" : "الميكروفون مفتوح";
      const hue = avatarSeed(participant.name);

      return `
        <article class="participant-card ${isSelf ? "self" : ""}" style="background:
          linear-gradient(135deg, rgba(18,34,56,0.96), rgba(18,34,56,0.88)),
          radial-gradient(circle at top left, hsla(${hue}, 82%, 62%, 0.15), transparent 48%);">
          <div class="participant-top">
            <div>
              <div class="participant-name">${escapeHtml(participant.name)}</div>
              <div class="participant-meta">معرّف الجلسة: ${escapeHtml(participant.peerId.slice(0, 8))}</div>
            </div>
            <span class="${stateClass}">${stateLabel}</span>
          </div>
        </article>
      `;
    })
    .join("");

  elements.participantsList.innerHTML = cards;
}

function upsertParticipant(participant) {
  state.participants.set(participant.peerId, participant);
  renderParticipants();
}

function removeParticipant(peerId) {
  state.participants.delete(peerId);
  renderParticipants();
}

async function ensureLocalAudio() {
  if (state.localStream) {
    return state.localStream;
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    },
    video: false
  });

  state.localStream = stream;
  state.localStream.getAudioTracks().forEach((track) => {
    track.enabled = !state.muted;
  });
  updateButtons();
  return stream;
}

function removePeerConnection(peerId) {
  const peer = state.peers.get(peerId);
  if (!peer) {
    return;
  }

  if (peer.audio) {
    peer.audio.srcObject = null;
    peer.audio.remove();
  }
  peer.connection.close();
  state.peers.delete(peerId);
}

function createAudioElement(peerId) {
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.playsInline = true;
  audio.dataset.peerId = peerId;
  document.body.appendChild(audio);
  return audio;
}

async function sendSignal(to, signal) {
  await api(`/api/rooms/${state.roomId}/signal`, {
    method: "POST",
    body: JSON.stringify({
      from: state.peerId,
      to,
      signal
    })
  });
}

function buildPeer(peerId) {
  const existing = state.peers.get(peerId);
  if (existing) {
    return existing;
  }

  const connection = new RTCPeerConnection(rtcConfig);
  const audio = createAudioElement(peerId);
  const peer = {
    connection,
    audio,
    pendingCandidates: []
  };

  state.localStream.getTracks().forEach((track) => {
    connection.addTrack(track, state.localStream);
  });

  connection.onicecandidate = (event) => {
    if (event.candidate) {
      sendSignal(peerId, {
        type: "candidate",
        candidate: event.candidate
      }).catch((error) => {
        setStatus(error.message, "error");
      });
    }
  };

  connection.ontrack = (event) => {
    const [remoteStream] = event.streams;
    audio.srcObject = remoteStream;
  };

  connection.onconnectionstatechange = () => {
    const failedStates = ["failed", "closed", "disconnected"];
    if (failedStates.includes(connection.connectionState)) {
      removePeerConnection(peerId);
    }
  };

  state.peers.set(peerId, peer);
  return peer;
}

async function createOfferFor(peerId) {
  const peer = buildPeer(peerId);
  const offer = await peer.connection.createOffer({
    offerToReceiveAudio: true,
    offerToReceiveVideo: false
  });
  await peer.connection.setLocalDescription(offer);
  await sendSignal(peerId, {
    type: "offer",
    description: peer.connection.localDescription
  });
}

async function handleSignal(from, signal) {
  const peer = buildPeer(from);

  if (signal.type === "offer") {
    await peer.connection.setRemoteDescription(new RTCSessionDescription(signal.description));
    for (const candidate of peer.pendingCandidates.splice(0)) {
      await peer.connection.addIceCandidate(candidate);
    }
    const answer = await peer.connection.createAnswer();
    await peer.connection.setLocalDescription(answer);
    await sendSignal(from, {
      type: "answer",
      description: peer.connection.localDescription
    });
    return;
  }

  if (signal.type === "answer") {
    await peer.connection.setRemoteDescription(new RTCSessionDescription(signal.description));
    for (const candidate of peer.pendingCandidates.splice(0)) {
      await peer.connection.addIceCandidate(candidate);
    }
    return;
  }

  if (signal.type === "candidate") {
    const candidate = new RTCIceCandidate(signal.candidate);
    if (peer.connection.remoteDescription) {
      await peer.connection.addIceCandidate(candidate);
    } else {
      peer.pendingCandidates.push(candidate);
    }
  }
}

async function publishMuteState() {
  if (!state.joined) {
    return;
  }

  await api(`/api/rooms/${state.roomId}/state`, {
    method: "POST",
    body: JSON.stringify({
      peerId: state.peerId,
      muted: state.muted
    })
  });
}

async function pollEvents() {
  if (!state.joined) {
    return;
  }

  try {
    const data = await api(
      `/api/rooms/${state.roomId}/events?peerId=${encodeURIComponent(state.peerId)}&since=${state.latestEventId}`
    );

    state.latestEventId = data.latestEventId;

    for (const event of data.events) {
      if (event.type === "peer-joined") {
        upsertParticipant(event.peer);
      }

      if (event.type === "peer-left") {
        removeParticipant(event.actorId);
        removePeerConnection(event.actorId);
      }

      if (event.type === "peer-state") {
        upsertParticipant(event.peer);
      }

      if (event.type === "signal" && event.targetId === state.peerId) {
        await handleSignal(event.actorId, event.signal);
      }
    }
  } catch (error) {
    setStatus(`انقطع الاتصال بالخادم: ${error.message}`, "error");
  } finally {
    if (state.joined) {
      state.pollTimer = window.setTimeout(pollEvents, 1200);
    }
  }
}

async function createOrJoinRoom(name, desiredRoom) {
  setStatus("نطلب إذن الميكروفون ثم نجهز الغرفة...", "loading");
  await ensureLocalAudio();

  let roomId = sanitizeRoomCode(desiredRoom);
  if (!roomId) {
    const created = await api("/api/rooms", {
      method: "POST",
      body: JSON.stringify({})
    });
    roomId = created.roomId;
  }

  const joined = await api(`/api/rooms/${roomId}/join`, {
    method: "POST",
    body: JSON.stringify({
      peerId: state.peerId,
      name
    })
  });

  state.roomId = joined.roomId;
  state.name = name;
  state.joined = true;
  state.latestEventId = joined.latestEventId;
  state.participants.clear();
  upsertParticipant(joined.self);
  joined.participants.forEach(upsertParticipant);

  const params = new URLSearchParams(window.location.search);
  params.set("room", state.roomId);
  window.history.replaceState({}, "", `${window.location.pathname}?${params.toString()}`);

  setStatus(`تم الدخول إلى الغرفة ${state.roomId}. شارك الرابط ليبدأ الآخرون بالانضمام.`, "success");
  updateButtons();
  renderParticipants();

  for (const participant of joined.participants) {
    await createOfferFor(participant.peerId);
  }

  window.clearTimeout(state.pollTimer);
  pollEvents();
}

async function leaveRoom() {
  window.clearTimeout(state.pollTimer);

  if (state.joined && state.roomId) {
    await api(`/api/rooms/${state.roomId}/leave`, {
      method: "POST",
      body: JSON.stringify({
        peerId: state.peerId
      })
    }).catch(() => {});
  }

  state.joined = false;
  state.latestEventId = 0;
  state.roomId = "";
  state.participants.clear();

  for (const peerId of state.peers.keys()) {
    removePeerConnection(peerId);
  }

  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }

  const params = new URLSearchParams(window.location.search);
  params.delete("room");
  const suffix = params.toString() ? `?${params.toString()}` : "";
  window.history.replaceState({}, "", `${window.location.pathname}${suffix}`);

  state.muted = false;
  renderParticipants();
  updateButtons();
  setStatus("غادرت الغرفة. يمكنك إنشاء واحدة جديدة في أي وقت.", "idle");
}

async function copyInviteLink() {
  if (!state.roomId) {
    return;
  }

  const inviteUrl = new URL(window.location.href);
  inviteUrl.searchParams.set("room", state.roomId);
  await navigator.clipboard.writeText(inviteUrl.toString());
  setStatus("تم نسخ رابط الدعوة. أرسله الآن لأي شخص تريد.", "success");
}

elements.entryForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const name = elements.displayName.value.trim().slice(0, 24);
  const roomCode = sanitizeRoomCode(elements.roomCode.value);

  if (!name) {
    setStatus("اكتب اسمك أولًا حتى ندخلك إلى الغرفة.", "error");
    return;
  }

  if (state.joined) {
    await leaveRoom();
  }

  elements.joinButton.disabled = true;

  try {
    await createOrJoinRoom(name, roomCode);
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    updateButtons();
  }
});

elements.copyInviteButton.addEventListener("click", () => {
  copyInviteLink().catch((error) => {
    setStatus(`تعذر نسخ الرابط: ${error.message}`, "error");
  });
});

elements.muteButton.addEventListener("click", async () => {
  if (!state.localStream) {
    return;
  }

  state.muted = !state.muted;
  state.localStream.getAudioTracks().forEach((track) => {
    track.enabled = !state.muted;
  });
  const self = state.participants.get(state.peerId);
  if (self) {
    upsertParticipant({ ...self, muted: state.muted });
  }
  updateButtons();
  publishMuteState().catch((error) => {
    setStatus(`تعذر تحديث الحالة: ${error.message}`, "error");
  });
});

elements.leaveButton.addEventListener("click", () => {
  leaveRoom().catch((error) => {
    setStatus(`تعذر مغادرة الغرفة: ${error.message}`, "error");
  });
});

window.addEventListener("beforeunload", () => {
  if (state.joined && state.roomId) {
    navigator.sendBeacon?.(
      `/api/rooms/${state.roomId}/leave`,
      JSON.stringify({ peerId: state.peerId })
    );
  }
});

function preloadRoomFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const room = sanitizeRoomCode(params.get("room") || "");
  if (room) {
    elements.roomCode.value = room;
    setStatus("تم العثور على رابط دعوة. اكتب اسمك ثم ادخل الغرفة.", "idle");
  }
}

preloadRoomFromUrl();
updateButtons();
renderParticipants();
