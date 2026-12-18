// ─── WebRTC – Camera & SocketIO ────────────────────────────────────────────────
// Make socket available globally for other scripts
window.socket = null;
window.localStream = null; // Make localStream globally available
let peerConnection = null;
let remoteSid = null;
let participantCount = 1;
const MEETING_ID = window.MEETING_ID;

// API Origin - handle static preview vs production.
// NOTE: ui.js owns these top-level `const` bindings (both scripts share one
// global lexical scope, and ui.js loads after webrtc.js but before any of
// this file's functions run). Redeclaring them here used to throw
// "Identifier has already been declared" and abort ALL of ui.js.
// Uses inside functions below resolve to ui.js's bindings at call time.

// DOM element references.
// NOTE: ui.js owns the top-level `const` bindings for these ids (videoElement,
// btnMute, btnVideo, iconMute, textMute, iconVideo, textVideo, audioBars) and
// both scripts share one global lexical scope — redeclaring them here used to
// throw "Identifier has already been declared", which aborted ALL of ui.js
// (no session join/heartbeat, no stat updates → dashboard stuck on
// "Session Pending / Analyzing..."). This file only ASSIGNS them.
// webrtc.js also has a null-safe `initializeDOMElements()` fallback below.

// Initialize DOM element references when needed.
// NOTE: ui.js owns these as top-level `const` bindings and assigns them at
// script-eval time. Re-assigning a const THROWS (TypeError: Assignment to
// constant variable), which used to kill the DOMContentLoaded handler below
// BEFORE the mute/cam click listeners were attached — dead buttons.
// ui.js's bindings are already correct, so this function is now a no-op
// kept only for the call sites that guard with it.
function initializeDOMElements() {
    return true;
}

const ADVANCED_ICE_SERVERS = {
    iceServers: [
        { urls: "stun:stun.l.google.com:19302" },
        { urls: "stun:stun1.l.google.com:19302" },
        { urls: "stun:stun2.l.google.com:19302" },
        { urls: "stun:global.stun.twilio.com:3478" }
    ],
    iceTransportPolicy: "all",
    bundlePolicy: "max-bundle"
};

let activeIceConfiguration = { ...ADVANCED_ICE_SERVERS };
let iceServersFetched = false;

async function fetchDynamicIceServers() {
    if (iceServersFetched) return activeIceConfiguration;
    try {
        const origin = (typeof API_BASE_ORIGIN !== 'undefined' && API_BASE_ORIGIN) ? API_BASE_ORIGIN : window.location.origin;
        const meetingParam = encodeURIComponent(window.MEETING_ID || (typeof MEETING_ID !== 'undefined' ? MEETING_ID : "") || "");
        const res = await fetch(`${origin}/api/ice-servers?meetingId=${meetingParam}`, {
            credentials: 'include'
        });
        if (res.ok) {
            const data = await res.json();
            if (data && data.iceServers && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
                activeIceConfiguration = data;
                iceServersFetched = true;
                console.log("[WebRTC] Successfully loaded dynamic ICE servers:", data.iceServers.length);
            }
        }
    } catch (err) {
        console.warn("[WebRTC] Using built-in ICE servers:", err);
    }
    return activeIceConfiguration;
}

// Prefetch dynamic ICE servers early
if (typeof window !== "undefined") {
    fetchDynamicIceServers().catch(() => {});
}

// ─── Network Quality Monitoring ───────────────────────────────────────────────
let networkMonitorInterval = null;

function updateNetworkBadge(quality, rtt, lossPercent) {
    const badge = document.getElementById("badge-network");
    const label = document.getElementById("badge-network-label");
    const icon = document.getElementById("badge-network-icon");
    if (!badge || !label) return;

    let badgeClass = "status-badge green";
    let iconClass = "ph ph-wifi-high";
    let text = `Net: ${quality}`;

    if (quality === "Poor") {
        badgeClass = "status-badge red";
        iconClass = "ph ph-wifi-low";
    } else if (quality === "Fair") {
        badgeClass = "status-badge yellow";
        iconClass = "ph ph-wifi-medium";
    } else if (quality === "Offline" || quality === "Reconnecting") {
        badgeClass = "status-badge red";
        iconClass = "ph ph-wifi-slash";
    }

    if (rtt !== null && rtt !== undefined && quality !== "Offline" && quality !== "Reconnecting") {
        text = `Net: ${quality} (${rtt}ms)`;
    }

    badge.className = badgeClass;
    label.textContent = text;
    if (icon) icon.className = iconClass;
}

function startNetworkQualityMonitor(pc) {
    if (networkMonitorInterval) clearInterval(networkMonitorInterval);
    networkMonitorInterval = setInterval(async () => {
        if (!pc || pc.connectionState !== "connected") {
            if (pc && (pc.connectionState === "disconnected" || pc.connectionState === "failed")) {
                updateNetworkBadge("Reconnecting");
            }
            return;
        }

        try {
            const stats = await pc.getStats();
            let rtt = null;
            let packetsLost = 0;
            let packetsReceived = 0;

            stats.forEach((report) => {
                if (report.type === "candidate-pair" && report.state === "succeeded") {
                    if (typeof report.currentRoundTripTime !== "undefined") {
                        rtt = Math.round(report.currentRoundTripTime * 1000);
                    }
                } else if (report.type === "inbound-rtp" && report.kind === "video") {
                    packetsLost = report.packetsLost || 0;
                    packetsReceived = report.packetsReceived || 0;
                }
            });

            let quality = "Good";
            const totalPackets = packetsLost + packetsReceived;
            const lossRate = totalPackets > 0 ? packetsLost / totalPackets : 0;

            if (rtt !== null) {
                if (rtt > 350 || lossRate > 0.10) {
                    quality = "Poor";
                } else if (rtt > 180 || lossRate > 0.04) {
                    quality = "Fair";
                }
            }
            updateNetworkBadge(quality, rtt, Math.round(lossRate * 100));
        } catch (err) {
            // Stats check is best-effort
        }
    }, 3000);
}

let makingOffer = false;
let ignoreOffer = false;
let watchdogStarted = false;
// Trickle-ICE queue: candidates that arrive before the peer's SDP (remote
// description) exists are buffered here and flushed after setRemoteDescription.
// Adding them earlier throws OperationError and the candidate was silently lost,
// which could strand the connection in a never-connecting state.
let pendingRemoteCandidates = [];
let recoveryTimer = null;
let pendingOfferAfterMedia = false;
let lastNegotiationAttempt = 0;

function hasLocalMedia() {
    const curStream = (typeof window !== "undefined" && window.localStream) || localStream;
    return !!(curStream && curStream.getTracks().length > 0);
}

// Queue-safe setRemoteDescription: applies the SDP, then flushes any ICE
// candidates that arrived first.
async function setRemoteDescriptionSafely(pc, sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const queued = pendingRemoteCandidates;
    pendingRemoteCandidates = [];
    for (const candidate of queued) {
        try {
            await pc.addIceCandidate(candidate);
        } catch (err) {
            console.warn("flushed candidate failed:", err);
        }
    }
}

function addIceCandidateSafely(candidate) {
    if (!peerConnection) {
        pendingRemoteCandidates.push(candidate);
        return;
    }
    if (!peerConnection.remoteDescription) {
        // Remote SDP not applied yet — queue instead of throwing.
        pendingRemoteCandidates.push(candidate);
        return;
    }
    peerConnection.addIceCandidate(candidate).catch((err) => {
        if (!ignoreOffer) console.error("ice candidate failed:", err);
    });
}

function createPeerConnection() {
    const pc = new RTCPeerConnection(activeIceConfiguration);

    pc.onicecandidate = (evt) => {
        if (evt.candidate && window.socket && window.socket.connected) {
            window.socket.emit("ice_candidate", {
                meetingId: MEETING_ID,
                candidate: evt.candidate,
                to: remoteSid,
            });
        }
    };

    pc.onconnectionstatechange = () => {
        console.log("WebRTC Connection State:", pc.connectionState);
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            updateNetworkBadge("Reconnecting");
            if (typeof UI_UPDATER !== 'undefined') {
                UI_UPDATER.addAuditAlert("Network Issue", "Video connection dropped. Attempting recovery.", "", true);
            }
            // Debounced auto-recovery — re-offer once, not on every state flip.
            if (remoteSid && pc.connectionState === 'failed' && !recoveryTimer) {
                recoveryTimer = setTimeout(() => {
                    recoveryTimer = null;
                    if (peerConnection === pc && hasLocalMedia()) {
                        if (pc.signalingState === "stable") {
                            createAndSendOffer();
                        } else {
                            // Collided negotiation — tear down and restart clean.
                            peerConnection.close();
                            peerConnection = null;
                            pendingRemoteCandidates = [];
                            peerConnection = createPeerConnection();
                            createAndSendOffer();
                        }
                    }
                }, 3000);
            }
        } else if (pc.connectionState === 'connected') {
            startNetworkQualityMonitor(pc);
            updateNetworkBadge("Good");
            if (typeof UI_UPDATER !== 'undefined') {
                UI_UPDATER.addAuditAlert("Connection Restored", "Video connection stabilized.");
            }
        } else if (pc.connectionState === 'closed') {
            updateNetworkBadge("Offline");
        }
    };

    pc.ontrack = (evt) => {
        const effectiveRole = (typeof userRole !== "undefined" ? userRole : (window.userRole || "")).toLowerCase();
        console.log("Received remote track:", evt.track.kind, "Role:", effectiveRole);
        const remoteStream = (evt.streams && evt.streams[0]) ? evt.streams[0] : new MediaStream([evt.track]);
        
        if (evt.track.kind === 'video') {
            // Host/interviewer: show remote (candidate) video in the main area.
            // Candidate: keep the self-view in main area and show the
            // interviewer in the corner PiP instead.
            if (effectiveRole === "host" || effectiveRole === "interviewer") {
                const mainVideo = document.getElementById("main-video");
                if (mainVideo) {
                    mainVideo.srcObject = remoteStream;
                    mainVideo.muted = false; // Unmute remote
                    mainVideo.style.background = ""; // Clear any placeholder background
                    
                    console.log("Setting remote video for host from candidate");
                    
                    // Aggressive autoplay handler for mobile/strict browsers
                    const playPromise = mainVideo.play();
                    if (playPromise !== undefined) {
                        playPromise.catch(error => {
                            console.warn("Autoplay blocked. Injecting manual play button overlay.", error);
                            let playBtn = document.getElementById("force-play-btn");
                            if (!playBtn) {
                                playBtn = document.createElement("button");
                                playBtn.id = "force-play-btn";
                                playBtn.textContent = "Tap to Play Video";
                                playBtn.style.cssText = "position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:9999;padding:15px 30px;font-size:1.2rem;border-radius:30px;background:var(--gradient-purple);color:white;border:none;cursor:pointer;box-shadow:0 10px 25px rgba(0,0,0,0.5);";
                                
                                playBtn.onclick = () => {
                                    mainVideo.play();
                                    playBtn.remove();
                                };
                                
                                if (mainVideo.parentElement) {
                                    mainVideo.parentElement.appendChild(playBtn);
                                }
                            }
                        });
                    }
                }
            } else {
                const remotePip = document.getElementById("remote-video-pip");
                const remoteVideo = document.getElementById("remote-video");
                if (remoteVideo) {
                    remoteVideo.srcObject = remoteStream;
                    remoteVideo.style.background = "";
                    remoteVideo.play().catch(e => console.warn("Remote video autoplay blocked", e));
                    if (remotePip) remotePip.style.display = "block";
                }
                console.log("Candidate showing interviewer in corner PiP");
            }
        } else if (evt.track.kind === 'audio') {
            if (effectiveRole === "host" || effectiveRole === "interviewer") {
                const mainVideo = document.getElementById("main-video");
                if (mainVideo) {
                    if (!mainVideo.srcObject) {
                        mainVideo.srcObject = remoteStream;
                    }
                    mainVideo.muted = false;
                    mainVideo.play().catch(e => console.log("Audio autoplay prevented", e));
                }
            } else {
                // Candidate must hear the interviewer. Main video is muted
                // (self-view, echo protection) so route remote audio to a
                // dedicated hidden audio element.
                const remoteAudio = document.getElementById("remote-audio");
                if (remoteAudio) {
                    remoteAudio.srcObject = remoteStream;
                    remoteAudio.play().catch(e => console.warn("Remote audio autoplay prevented", e));
                }
            }
        }
    };

    const curStream = (typeof window !== "undefined" && window.localStream) || (typeof localStream !== "undefined" ? localStream : null);
    if (curStream) {
        curStream.getTracks().forEach((track) =>
            pc.addTrack(track, curStream)
        );
    }

    return pc;
}

async function createAndSendOffer() {
    if (!peerConnection) return;
    if (!window.socket || !window.socket.connected) return; // recovery offers are dropped otherwise
    if (!hasLocalMedia()) {
        // Camera not ready (slow permission prompt / retry): an offer without
        // media tracks negotiates a media-less session that was never
        // renegotiated — neither side ever saw the other. Retry once the
        // stream arrives (see startWebcam).
        console.warn("createAndSendOffer: no local media yet — deferring until camera is ready.");
        pendingOfferAfterMedia = true;
        return;
    }
    try {
        makingOffer = true;
        lastNegotiationAttempt = Date.now();
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);
        window.socket.emit("offer", {
            meetingId: MEETING_ID,
            sdp: peerConnection.localDescription,
            to: remoteSid,
        });
    } catch (err) {
        console.error("createOffer failed:", err);
    } finally {
        makingOffer = false;
    }
}

function setupSocket() {
    if (typeof io === "undefined" || !MEETING_ID) return;

    // Watchdog: both peers are in the room but negotiation stalled (dropped
    // glare offer, dead socket-id routing, ICE failure without a state flip).
    // Periodically force a clean re-negotiation until media connects.
    if (!watchdogStarted) {
        watchdogStarted = true;
        setInterval(() => {
            if (!remoteSid || participantCount < 2) return;
            if (!hasLocalMedia()) return;
            const state = peerConnection ? peerConnection.connectionState : "none";
            if (state === "connected") return;
            if (makingOffer) return;
            const since = Date.now() - lastNegotiationAttempt;
            if (since > 12000) {
                console.warn("[WebRTC] Negotiation watchdog: re-negotiating (state:", state, ")");
                if (peerConnection) {
                    peerConnection.close();
                    peerConnection = null;
                }
                pendingRemoteCandidates = [];
                ignoreOffer = false;
                peerConnection = createPeerConnection();
                createAndSendOffer();
            }
        }, 6000);
    }

    window.socket = io(API_ORIGIN, {
        transports: ["websocket", "polling"],
        reconnectionAttempts: 10,
        reconnectionDelay: 1000,
        timeout: 20000
    });

    window.socket.on("connect", () => {
        console.log("[Socket] Connected to server");
        window.socket.emit("join_meeting", {
            meetingId: MEETING_ID,
            userName: currentDisplayName,
            role: userRole,
            hostToken: (typeof HOST_TOKEN !== "undefined" ? HOST_TOKEN : "") || "",
        });
        window.socket.emit("media_state_change", {
            meetingId: MEETING_ID,
            role: userRole,
            isMuted: isMuted,
            isVideoStopped: isVideoStopped
        });
    });

    window.socket.on("error", (data) => {
        console.error("[Socket] Server error:", data);
        if (data && data.message) {
            if (typeof UI_UPDATER !== "undefined") {
                UI_UPDATER.addAuditAlert("Connection Error", data.message, "", true);
            }
        }
    });

    window.socket.on("room_info", async (data) => {
        const peers = data.participants || [];
        participantCount = peers.length;
        if (participantCount >= 2 && !sessionStartTime) {
            sessionStartTime = Date.now();
        }
        if (data.proctoringSettings) {
            window.proctoringSettings = data.proctoringSettings;
            console.log("[Socket] Received proctoring settings from room info:", window.proctoringSettings);
        }
        if (data.networkStats && (userRole === "host" || userRole === "interviewer")) {
            const ispEl = document.getElementById("stat-network-isp");
            const vpnEl = document.getElementById("stat-network-vpn");
            if (ispEl) {
                ispEl.textContent = `${data.networkStats.isp} (${data.networkStats.location})`;
                ispEl.className = "white-text";
            }
            if (vpnEl) {
                vpnEl.textContent = data.networkStats.isVpnOrProxy ? "VPN/Proxy Detected" : "Secure (Direct)";
                vpnEl.className = data.networkStats.isVpnOrProxy ? "danger-text" : "green-text";
            }
        }

        // Discover other participant in the room if present
        const mySid = window.socket ? window.socket.id : null;
        const otherPeer = peers.find(p => {
            const sid = p.socketId || p.socket_id;
            return sid && sid !== mySid;
        });

        if (otherPeer) {
            const peerSid = otherPeer.socketId || otherPeer.socket_id;
            // Always re-sync routing: after a peer reconnect their socket id
            // changes, and offers/answers/ICE targeted at the old sid are
            // silently delivered to nobody.
            if (peerSid) remoteSid = peerSid;
            console.log("[Socket] Peer found in room_info:", remoteSid);
            if (!peerConnection && remoteSid) {
                // If the camera isn't ready yet, createAndSendOffer defers and
                // startWebcam flushes the offer once media arrives.
                pendingRemoteCandidates = [];
                ignoreOffer = false;
                peerConnection = createPeerConnection();
                await createAndSendOffer();
            }
        }
        console.log("[Socket] Room info received:", data);
    });

    window.socket.on("session_status", (data) => {
        console.log("[Socket] Session status update received:", data);
        if (data.bothPresent && (userRole === "host" || userRole === "interviewer")) {
            console.log("[Host] Session started - both participants connected");
            if (typeof UI_UPDATER !== 'undefined') {
                UI_UPDATER.addAuditAlert("Session Started", "Both interviewer and candidate are now connected.");
            }
        }
        
        // Enable kiosk mode for candidates when session starts
        if (data.bothPresent && userRole === "candidate") {
            console.log("[Candidate] Enabling kiosk mode for secure proctoring");
            // The extension's content.js runs in the isolated world and CANNOT
            // see page-dispatched CustomEvents, so relay via postMessage (the
            // same cross-world bridge proctoring.js uses for violations). The
            // old CustomEvent-only dispatch silently never reached the guard.
            try {
                window.postMessage({ type: "proctoring_kiosk_enable" }, window.location.origin);
            } catch (e) {
                window.dispatchEvent(new CustomEvent("proctoring_kiosk_enable"));
            }

            if (typeof UI_UPDATER !== 'undefined') {
                UI_UPDATER.addAuditAlert("Kiosk Mode Enabled", "Full-screen lock activated for secure proctoring");
            }
        }
    });

    window.socket.on("user_joined", async (data) => {
        console.log("[Socket] User joined:", data);
        const joinedSid = data.sid || data.socketId || data.id;
        // Re-join of the peer we're already negotiating with (socket reconnect):
        // don't tear down a working connection. The room_info that follows the
        // rejoin re-syncs routing.
        if (joinedSid && joinedSid === remoteSid && peerConnection) {
            console.log("[Socket] Peer re-joined with same socket id — keeping peer connection");
            return;
        }
        remoteSid = joinedSid;
        participantCount = Math.max(participantCount, 2);
        if (!sessionStartTime) sessionStartTime = Date.now();
        
        if (typeof UI_UPDATER !== 'undefined' && UI_UPDATER.addAuditAlert) {
            UI_UPDATER.addAuditAlert("Participant Joined", `${data.userName || 'Candidate'} joined the meeting.`);
        }
        
        // Tear down any stale connection before negotiating with the new peer
        if (peerConnection) {
            peerConnection.close();
            peerConnection = null;
        }
        pendingRemoteCandidates = [];
        ignoreOffer = false;
        peerConnection = createPeerConnection();
        await createAndSendOffer();
    });

    window.socket.on("offer", async (data) => {
        remoteSid = data.from;
        
        if (!peerConnection) {
            peerConnection = createPeerConnection();
        }
        
        // Perfect negotiation. Glare happens because the joining peer offers
        // (on room_info) at the same moment the already-present peer offers
        // (on user_joined). One side must yield. We make the CANDIDATE the
        // polite peer and the HOST/INTERVIEWER the impolite one, so exactly
        // one offer survives the collision instead of both rolling back and
        // answering an offer the other had already discarded (which is why
        // neither side ever saw the other's video).
        const myRole = (typeof userRole !== "undefined" ? userRole : (window.userRole || "")).toLowerCase();
        const polite = !(myRole === "host" || myRole === "interviewer");
        const offerCollision = makingOffer || peerConnection.signalingState !== "stable";

        // Impolite peer drops the colliding offer; the ICE handler uses this
        // flag to also ignore the accompanying candidates.
        ignoreOffer = !polite && offerCollision;
        if (ignoreOffer) {
            return;
        }

        // Polite peer rolls its own pending offer back to stable so it can
        // accept (and answer) the incoming one. Rollback is only legal in
        // "have-local-offer" — in any other non-stable state the safest exit
        // is a clean teardown + re-negotiation as the answerer, instead of
        // throwing and silently dropping the peer's offer (deadlock: both
        // sides connected, neither displaying the other).
        if (offerCollision) {
            if (peerConnection.signalingState === "have-local-offer") {
                try {
                    await peerConnection.setLocalDescription({ type: "rollback" });
                } catch (rollbackErr) {
                    console.warn("offer collision: rollback failed, restarting pc:", rollbackErr);
                    peerConnection.close();
                    peerConnection = null;
                    pendingRemoteCandidates = [];
                    peerConnection = createPeerConnection();
                }
            } else {
                console.warn("offer collision in signalingState", peerConnection.signalingState, "— restarting peer connection");
                peerConnection.close();
                peerConnection = null;
                pendingRemoteCandidates = [];
                peerConnection = createPeerConnection();
            }
            makingOffer = false;
        }

        try {
            await setRemoteDescriptionSafely(peerConnection, data.sdp);
            // Ensure any local tracks we have are attached before answering
            const curStream = window.localStream || localStream;
            if (curStream) {
                const senders = peerConnection.getSenders();
                for (const track of curStream.getTracks()) {
                    if (!senders.some(s => s.track && s.track.id === track.id)) {
                        peerConnection.addTrack(track, curStream);
                    }
                }
            }
            const answer = await peerConnection.createAnswer();
            await peerConnection.setLocalDescription(answer);
            window.socket.emit("answer", {
                meetingId: MEETING_ID,
                sdp: peerConnection.localDescription,
                to: remoteSid,
            });
            if (!sessionStartTime) sessionStartTime = Date.now();
        } catch (err) {
            console.error("offer handler failed:", err);
        }
    });

    window.socket.on("meeting_ended", (data) => {
        console.log("[Socket] Meeting ended received:", data);
        handleMeetingEnded(data ? data.message : "The interview session has been ended by the host.");
    });

    window.socket.on("answer", async (data) => {
        if (ignoreOffer) {
            // The offer this answer refers to was dropped during glare — ignore.
            return;
        }
        if (!peerConnection) return;
        try {
            await setRemoteDescriptionSafely(peerConnection, data.sdp);
        } catch (err) { 
            console.error("answer handling failed:", err);
        }
    });

    window.socket.on("ice_candidate", async (data) => {
        if (!data.candidate) return;
        if (ignoreOffer) return; // candidates for a dropped colliding offer
        try {
            addIceCandidateSafely(new RTCIceCandidate(data.candidate));
        } catch (err) { 
            if (!ignoreOffer) {
                console.error("ice candidate failed:", err);
            }
        }
    });
    
    window.socket.on("user_left", (data) => {
        if (typeof UI_UPDATER !== 'undefined' && UI_UPDATER.addAuditAlert) {
            UI_UPDATER.addAuditAlert("Participant Left", `${data.userName || 'Candidate'} left the meeting.`, "", true);
        }
        if (peerConnection) {
            peerConnection.close();
            peerConnection = null;
        }
        pendingRemoteCandidates = [];
        ignoreOffer = false;
        makingOffer = false;
        pendingOfferAfterMedia = false;
        const remoteVideo = document.getElementById("remote-video");
        const remotePip = document.getElementById("remote-video-pip");
        const remoteAudio = document.getElementById("remote-audio");
        if (remoteVideo) { remoteVideo.srcObject = null; }
        if (remotePip) { remotePip.style.display = "none"; }
        if (remoteAudio) { remoteAudio.srcObject = null; }
        // Return to local stream view only for candidates
        const mainVideo = document.getElementById("main-video");
        const curStream = (typeof window !== "undefined" && window.localStream) || (typeof localStream !== "undefined" ? localStream : null);
        if (userRole === "candidate" && curStream && mainVideo) {
            mainVideo.srcObject = curStream;
            mainVideo.muted = true;
            mainVideo.style.background = "";
            mainVideo.play().catch(e => console.log(e));
        } else if ((userRole === "host" || userRole === "interviewer") && mainVideo) {
            // Host shows placeholder when participant leaves
            mainVideo.srcObject = null;
            mainVideo.style.background = "linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)";
            console.log("Host showing placeholder after participant left");
        }
    });

    window.socket.on("audit_event", (data) => {
        if (typeof UI_UPDATER !== "undefined" && UI_UPDATER.addAuditAlert) {
            // pass fromRemote = true to prevent infinite loop
            UI_UPDATER.addAuditAlert(data.title, data.message, data.confidence, data.isCritical, true);
        }
    });

    window.socket.on("badge_update", (data) => {
        if (data.role !== userRole) {
            const el = document.getElementById(data.badgeId);
            const labelEl = document.getElementById(data.badgeId + "-label");
            const iconEl = document.getElementById(data.badgeId + "-icon");
            // Set broadcast = false to prevent infinite loops
            setBadge(el, labelEl, iconEl, data.text, data.tone, data.iconClass, false);
        }
    });

    window.socket.on("settings_update", (data) => {
        console.log("[Socket] Settings update received:", data);
        if (data && data.settings) {
            window.proctoringSettings = data.settings;
            console.log("[Socket] Updated proctoring settings:", window.proctoringSettings);
            
            // Dispatch event for candidate UI
            window.dispatchEvent(new CustomEvent('settings_update', {
                detail: { settings: data.settings }
            }));
            
            // For candidate, show notification about settings change
            if (userRole === "candidate") {
                const notification = document.createElement('div');
                notification.className = 'settings-notification';
                notification.style.cssText = "position:fixed;top:20px;right:20px;background:rgba(108,78,177,0.9);color:white;padding:12px 20px;border-radius:8px;z-index:1000;animation:slideIn 0.3s ease-out;";
                notification.textContent = "Host updated proctoring settings";
                document.body.appendChild(notification);
                
                setTimeout(() => {
                    notification.style.animation = "slideOut 0.3s ease-out";
                    setTimeout(() => notification.remove(), 300);
                }, 3000);
            }
        }
    });

    window.socket.on("remote_control", (data) => {
        console.log("[Socket] Remote control received:", data);
        if (userRole === "candidate") {
            if (data.action === "mute") {
                const targetMute = !!data.value;
                console.log("[Remote Control] Mute command - current:", isMuted, "target:", targetMute);
                if (isMuted !== targetMute) {
                    toggleMute();
                    console.log("[Remote Control] Mute toggled to:", isMuted);
                    
                    // Dispatch event for UI feedback
                    window.dispatchEvent(new CustomEvent('remote_control_applied', {
                        detail: { action: 'mute', value: isMuted }
                    }));
                }
            } else if (data.action === "camera") {
                const targetVideoStopped = !!data.value;
                console.log("[Remote Control] Camera command - current:", isVideoStopped, "target:", targetVideoStopped);
                if (isVideoStopped !== targetVideoStopped) {
                    toggleVideo();
                    console.log("[Remote Control] Camera toggled to:", isVideoStopped);
                    
                    // Dispatch event for UI feedback
                    window.dispatchEvent(new CustomEvent('remote_control_applied', {
                        detail: { action: 'camera', value: isVideoStopped }
                    }));
                }
            }
        }
    });

    window.socket.on("media_state_change", (data) => {
        console.log("[Socket] Media state change received:", data);
        if (data.role === "candidate") {
            window.candidateMicMuted = data.isMuted;
            window.candidateVideoStopped = data.isVideoStopped;
            console.log("[Socket] Updated candidate state - muted:", window.candidateMicMuted, "video stopped:", window.candidateVideoStopped);
            if (userRole === "host" || userRole === "interviewer") {
                updateModeratorButtonsUI();
                
                // If candidate video is stopped, show placeholder on host side
                const mainVideoEl = document.getElementById("main-video");
                if (window.candidateVideoStopped && mainVideoEl && mainVideoEl.srcObject) {
                    // Keep the video element but show a placeholder overlay
                    console.log("[Socket] Candidate video stopped, showing placeholder on host");
                }
            }
        }
    });

    window.socket.on("browser_stats_update", (data) => {
        console.log("[Socket] Browser stats update received:", data);
        if (userRole === "host" || userRole === "interviewer") {
            const tabEl = document.getElementById("stat-tab-switches");
            const copyEl = document.getElementById("stat-copy-paste");
            if (tabEl) {
                tabEl.textContent = (data.tabSwitchCount || 0).toString();
                tabEl.className = data.tabSwitchCount > 0 ? "danger-text" : "gray-text";
            }
            if (copyEl) {
                copyEl.textContent = (data.copyPasteCount || 0).toString();
                copyEl.className = data.copyPasteCount > 0 ? "danger-text" : "gray-text";
            }
        }
    });

    window.socket.on("audio_metrics_update", (data) => {
        if (userRole === "host" || userRole === "interviewer") {
            const voiceBar = document.getElementById('voice-level-bar');
            const voiceVal = document.getElementById('voice-level-value');
            const voiceStatus = document.getElementById('voice-status');
            const pitchEl = document.getElementById('voice-pitch');
            const stressEl = document.getElementById('voice-stress');

            if (voiceBar) voiceBar.style.width = `${data.level}%`;
            if (voiceVal) voiceVal.textContent = `${data.level}%`;
            if (voiceStatus) {
                voiceStatus.textContent = data.voiceStatusText;
                voiceStatus.className = data.voiceStatusClass;
            }
            if (pitchEl) pitchEl.textContent = data.pitchText;
            if (stressEl) {
                stressEl.textContent = data.stressText;
                stressEl.className = data.stressClass;
            }

            if (audioBars) {
                const height = Math.min(100, Math.max(10, data.level * 2));
                audioBars.style.height = `${height}%`;
                audioBars.style.visibility = window.candidateMicMuted ? "hidden" : "visible";
            }
        }
    });

    window.socket.on("network_stats_update", (data) => {
        console.log("[Socket] Network stats update received:", data);
        if (userRole === "host" || userRole === "interviewer") {
            const ispEl = document.getElementById("stat-network-isp");
            const vpnEl = document.getElementById("stat-network-vpn");
            if (ispEl) {
                ispEl.textContent = `${data.isp || "Unknown"} (${data.location || "Unknown"})`;
                ispEl.className = "white-text";
            }
            if (vpnEl) {
                vpnEl.textContent = data.isVpnOrProxy ? "VPN/Proxy Detected" : "Secure (Direct)";
                vpnEl.className = data.isVpnOrProxy ? "danger-text" : "green-text";
            }
        }
    });

    window.socket.on("gaze_update", (data) => {
        console.log("[Socket] Gaze update received:", data);
        if (userRole === "host" || userRole === "interviewer") {
            // Mark proctoring as active when host receives first gaze data
            window.proctoringActive = true;
            if (typeof totalGazeFrames !== "undefined") totalGazeFrames++;
            updateGazeUI(data.gazeData);
            const aiLabel = document.getElementById("badge-ai-engine-label");
            const aiBadge = document.getElementById("badge-ai-engine");
            if (aiLabel && aiBadge && data.gazeData) {
                const isClientWasm = data.gazeData.source === "client-wasm";
                aiLabel.textContent = isClientWasm ? "AI: Candidate WASM" : "AI: Server Active";
                aiBadge.className = isClientWasm ? "status-badge green" : "status-badge yellow";
            }
            if (data.gazeData && data.gazeData.annotatedFrame) {
                const img = document.getElementById("annotated-gaze-feed");
                if (img) img.src = data.gazeData.annotatedFrame;
            }
        }
    });
}

// ─── Camera Permission Helpers ────────────────────────────────────────────
// getUserMedia only exists in a "secure context" (HTTPS, or http://localhost /
// 127.0.0.1). Opening the app via a LAN IP (http://10.x.x.x:5000) makes
// navigator.mediaDevices undefined, so the browser locks the camera no matter
// what the OS/browser permission settings say.
function cameraErrorInfo(error) {
    const name = (error && error.name) || "";
    const message = (error && error.message) || "";
    switch (name) {
        case "NotSecureContext":
            return {
                title: "Camera is locked — page is not secure",
                message: "Your browser blocks camera & microphone access on this address.",
                hint: "This looks like a network/LAN address (http://10.x.x.x:5000), which browsers treat as insecure. Open the app at http://localhost:5000, or serve it over HTTPS, to use the camera.",
                retryLabel: "Retry Camera",
            };
        case "NotAllowedError":
        case "PermissionDeniedError":
        case "SecurityError":
            return {
                title: "Camera & microphone permission blocked",
                message: "The browser is preventing this site from using your camera/microphone.",
                hint: "Click the camera icon (or padlock) in the address bar → choose “Allow” → then press Retry. If no permission prompt ever appears, the page may not be secure — use http://localhost:5000 or HTTPS.",
                retryLabel: "I granted access — Retry",
            };
        case "NotFoundError":
        case "DevicesNotFoundError":
            return {
                title: "No camera found",
                message: "No camera device was detected on this machine.",
                hint: "Plug in / enable a camera, make sure no other app is using it, then press Retry.",
                retryLabel: "Retry Camera",
            };
        case "NotReadableError":
        case "TrackStartError":
        case "AbortError":
            return {
                title: "Camera is busy or unreadable",
                message: "Your camera could not be started — it is probably in use by another application.",
                hint: "Close apps that may hold the camera (Zoom, Teams, Meet, OBS, the camera app), then press Retry.",
                retryLabel: "Retry Camera",
            };
        case "OverconstrainedError":
            return {
                title: "Camera unsupported",
                message: "Your camera did not start with the requested settings.",
                hint: "Press Retry to fall back to basic camera settings.",
                retryLabel: "Retry Camera",
            };
        default:
            return {
                title: "Camera could not start",
                message: `Unexpected error: ${message || name || "unknown"}`,
                hint: "Press Retry to try starting the camera again.",
                retryLabel: "Retry Camera",
            };
    }
}

function showCameraErrorOverlay(info) {
    // Surface the cause + fix in a visible overlay instead of the tiny status
    // pill, and give the user a one-click retry after they fix permissions.
    let overlay = document.getElementById("camera-error-overlay");
    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "camera-error-overlay";
        overlay.style.cssText = "position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483000;background:rgba(10,10,20,.72);display:flex;align-items:center;justify-content:center;padding:16px;font-family:Inter,system-ui,sans-serif;";
        document.body.appendChild(overlay);
    }
    const box = document.createElement("div");
    box.style.cssText = "max-width:460px;width:100%;background:#fff;color:#111827;border-radius:14px;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.4);";
    box.innerHTML = `
        <div style="font-size:1.05rem;font-weight:700;margin-bottom:8px;">⚠️ ${info.title}</div>
        <div style="font-size:.92rem;line-height:1.5;color:#374151;margin-bottom:8px;">${info.message}</div>
        ${info.hint ? `<div style="font-size:.85rem;line-height:1.45;color:#6b7280;background:#f3f4f6;border-radius:8px;padding:10px 12px;margin-bottom:14px;">${info.hint}</div>` : ""}
        <button type="button" style="width:100%;padding:11px 14px;border:none;border-radius:10px;background:#7c3aed;color:#fff;font-size:.95rem;font-weight:600;cursor:pointer;">${info.retryLabel}</button>
    `;
    overlay.innerHTML = "";
    overlay.appendChild(box);
    box.querySelector("button").onclick = () => {
        overlay.remove();
        startWebcam();
    };
}

async function startWebcam() {
    try {
        initializeDOMElements();
        
        // Camera APIs only exist in secure contexts (HTTPS / localhost).
        // Detect this up-front and explain it, instead of a generic "denied".
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
            console.error("startWebcam: navigator.mediaDevices unavailable — page is not in a secure context (HTTPS or localhost).");
            if (typeof setGazeAlert === 'function') {
                setGazeAlert("Camera locked: open http://localhost:5000 or HTTPS", true);
            }
            if (typeof UI_UPDATER !== 'undefined') {
                UI_UPDATER.addAuditAlert("Hardware Error", "Camera locked by browser: page is not served over HTTPS/localhost.", "", true);
            }
            showCameraErrorOverlay(cameraErrorInfo({ name: "NotSecureContext" }));
            return;
        }

        if (window.localStream && window.localStream.active && window.localStream.getTracks().length > 0) {
            localStream = window.localStream;
            console.log("[WebRTC] Reusing active localStream from Green Room device setup.");
        } else {
            try {
                localStream = await navigator.mediaDevices.getUserMedia({
                    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
                    audio: {
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true,
                    },
                });
                window.localStream = localStream; // Make globally accessible
            } catch {
                console.warn("High-res video failed, falling back to basic constraints.");
                try {
                    localStream = await navigator.mediaDevices.getUserMedia({
                        video: true,
                        audio: true,
                    });
                    window.localStream = localStream; // Make globally accessible
                } catch {
                    console.warn("Video+Audio failed, falling back to Video only.");
                    localStream = await navigator.mediaDevices.getUserMedia({
                        video: true,
                        audio: false,
                    });
                    window.localStream = localStream; // Make globally accessible
                }
            }
        }

        // Set local stream to the new small PiP video
        const localVideo = document.getElementById("local-video");
        const pipContainer = document.getElementById("pip-container");
        
        if (localVideo) {
            localVideo.srcObject = localStream;
            localVideo.style.background = ""; // Clear any placeholder
            
            // For candidates, hide PiP since they use main video area
            if (userRole === "candidate" && pipContainer) {
                pipContainer.style.display = "none";
                console.log("[WebRTC] Hidden PiP container for candidate (using main video area)");
            } else if (pipContainer) {
                pipContainer.style.display = "block";
                console.log("[WebRTC] PiP container visible for host");
            }
            
            try { await localVideo.play(); } catch { }
        }

        // Set main video view
        const mainVideoEl = document.getElementById("main-video");
        if (userRole === "candidate" && mainVideoEl && !mainVideoEl.srcObject) {
            mainVideoEl.srcObject = localStream;
            mainVideoEl.muted = true; // Prevent echo
            mainVideoEl.style.background = ""; // Clear any placeholder
            try { await mainVideoEl.play(); } catch { }
            console.log("[WebRTC] Set local video in main area for candidate");
        } else if ((userRole === "host" || userRole === "interviewer") && mainVideoEl) {
            // Host shows placeholder until candidate joins
            mainVideoEl.style.background = "linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)";
            console.log("Host waiting for remote video from candidate");
        }

        if (localStream.getAudioTracks().length > 0) {
            console.log("[WebRTC] Audio tracks found:", localStream.getAudioTracks().length);
            setupAudioAnalysis(localStream);
        } else {
            console.warn("[WebRTC] No audio tracks found in local stream");
        }

        // If a peer connection already exists (e.g. the user fixed camera
        // permissions AFTER joining), swap the tracks in place and renegotiate
        // so the remote side receives the newly granted media.
        if (peerConnection) {
            try {
                const senders = peerConnection.getSenders();
                const localTrackIds = new Set(localStream.getTracks().map((t) => t.id));
                for (const sender of senders) {
                    if (sender.track && !localTrackIds.has(sender.track.id)) {
                        peerConnection.removeTrack(sender);
                    }
                }
                for (const track of localStream.getTracks()) {
                    const alreadySent = senders.some(
                        (s) => s.track && s.track.id === track.id,
                    );
                    if (!alreadySent) {
                        peerConnection.addTrack(track, localStream);
                    }
                }
                if (peerConnection.signalingState === "stable") {
                    createAndSendOffer();
                }
            } catch (renegErr) {
                console.warn("[WebRTC] Could not renegotiate after camera restart:", renegErr);
            }
        }

        // An earlier offer attempt was deferred because the camera wasn't
        // ready yet (permission prompt, retry). Now that media exists,
        // kick negotiation off again so the peer stops waiting.
        if (pendingOfferAfterMedia) {
            pendingOfferAfterMedia = false;
            if (!peerConnection && remoteSid) {
                peerConnection = createPeerConnection();
            }
            if (peerConnection && peerConnection.signalingState === "stable") {
                console.log("[WebRTC] Local media ready — flushing deferred offer");
                createAndSendOffer();
            }
        }

        if (typeof updateShieldStatus === 'function') {
            updateShieldStatus(true);
        }
        console.log("Webcam started successfully.");
        if (typeof window.scanMediaDevices === "function") {
            window.scanMediaDevices();
        }
        
        // Initialize UI elements after webcam starts
        if (typeof UI_UPDATER !== 'undefined' && UI_UPDATER.addAuditAlert) {
            UI_UPDATER.addAuditAlert("Camera Started", "Camera and microphone successfully initialized.");
        }
        
    } catch (error) {
        console.error("startWebcam:", error);
        if (typeof setGazeAlert === 'function') {
            setGazeAlert("Camera access denied or locked. Please check permissions.", true);
        }
        if (typeof UI_UPDATER !== 'undefined') {
            UI_UPDATER.addAuditAlert("Hardware Error", "Camera could not be accessed. It may be locked by another application.", "", true);
        }
        showCameraErrorOverlay(cameraErrorInfo(error));
    }
}

// ─── Audio / Video Toggles ────────────────────────────────────────────────────
function toggleMute() {
    if (!localStream) return;
    const audioTracks = localStream.getAudioTracks();

    // Remove No Mic hardblock to allow visual toggling
    if (audioTracks.length === 0) {
        console.warn("Toggling mute visually despite no audio track present.");
    }

    isMuted = !isMuted;
    window.isMuted = isMuted; // Update global state
    audioTracks.forEach((t) => (t.enabled = !isMuted));

    if (isMuted) {
        if (iconMute) iconMute.classList.replace("ph-microphone", "ph-microphone-slash");
        if (iconMute) iconMute.style.color = "#ef4444";
        if (textMute) textMute.textContent = "Unmute";
        // Pause audio bars animation
        if (audioBars) audioBars.style.visibility = "hidden";
    } else {
        if (iconMute) iconMute.classList.replace("ph-microphone-slash", "ph-microphone");
        if (iconMute) iconMute.style.color = "";
        if (textMute) textMute.textContent = "Mute";
        if (audioBars) audioBars.style.visibility = "visible";
    }

    if (window.socket && window.socket.connected) {
        window.socket.emit("media_state_change", {
            meetingId: MEETING_ID,
            role: userRole,
            isMuted: isMuted,
            isVideoStopped: isVideoStopped
        });
    }
}

function toggleVideo() {
    if (!localStream) return;
    const videoTracks = localStream.getVideoTracks();

    if (videoTracks.length === 0) {
        if (textVideo) textVideo.textContent = "No Cam";
        return;
    }

    isVideoStopped = !isVideoStopped;
    window.isVideoStopped = isVideoStopped; // Update global state
    videoTracks.forEach((t) => (t.enabled = !isVideoStopped));

    if (isVideoStopped) {
        if (iconVideo) iconVideo.classList.replace("ph-video-camera", "ph-video-camera-slash");
        if (iconVideo) iconVideo.style.color = "#ef4444";
        if (textVideo) textVideo.textContent = "Start Cam";
        
        // For candidate, show placeholder when camera is off
        const mainVideoEl = document.getElementById("main-video");
        if (userRole === "candidate" && mainVideoEl) {
            mainVideoEl.style.background = "linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)";
            mainVideoEl.srcObject = null; // Clear video stream
        }
    } else {
        if (iconVideo) iconVideo.classList.replace("ph-video-camera-slash", "ph-video-camera");
        if (iconVideo) iconVideo.style.color = "";
        if (textVideo) textVideo.textContent = "Stop Cam";
        
        // For candidate, restore video when camera is on
        const mainVideoEl = document.getElementById("main-video");
        const curStream = (typeof window !== "undefined" && window.localStream) || (typeof localStream !== "undefined" ? localStream : null);
        if (userRole === "candidate" && mainVideoEl && curStream) {
            mainVideoEl.style.background = "";
            mainVideoEl.srcObject = curStream;
            mainVideoEl.play().catch(e => console.log("Video play error:", e));
        }
    }

    if (window.socket && window.socket.connected) {
        window.socket.emit("media_state_change", {
            meetingId: MEETING_ID,
            role: userRole,
            isMuted: isMuted,
            isVideoStopped: isVideoStopped
        });
    }
}

// Wire buttons - wait for DOM to be ready.
// Guard against double-attachment: ui.js's load handler and this handler can
// both run, and duplicate listeners would make one click toggle twice.
document.addEventListener("DOMContentLoaded", () => {
    if (btnMute && !btnMute.dataset.wired) {
        btnMute.dataset.wired = "1";
        btnMute.addEventListener("click", toggleMute);
    }
    if (btnVideo && !btnVideo.dataset.wired) {
        btnVideo.dataset.wired = "1";
        btnVideo.addEventListener("click", toggleVideo);
    }
});

// ─── Screen Share ──────────────────────────────────────────────────────
let screenStream = null;
let screenVideoEl = null;

const badgeScreenShare = document.getElementById("badge-screen-share");
const badgeShareLabel = document.getElementById("badge-share-label");
const badgeShareIcon = document.getElementById("badge-share-icon");

async function toggleScreenShare() {
    if (screenStream) {
        screenStream.getTracks().forEach((t) => t.stop());
        screenStream = null;
        if (screenVideoEl) {
            screenVideoEl.remove();
            screenVideoEl = null;
        }
        setBadge(badgeScreenShare, badgeShareLabel, badgeShareIcon, "Share Screen", "", "ph ph-monitor-arrow-up");
        if (typeof UI_UPDATER !== 'undefined' && UI_UPDATER.addAuditAlert) {
            UI_UPDATER.addAuditAlert(
                "Screen share stopped",
                "Screen sharing ended.",
                "User action",
            );
        }
        return;
    }

    try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({
            video: { cursor: "always" },
            audio: false,
        });

        screenVideoEl = document.createElement("video");
        screenVideoEl.srcObject = screenStream;
        screenVideoEl.autoplay = true;
        screenVideoEl.muted = true;
        screenVideoEl.playsInline = true;
        screenVideoEl.className = "screen-share-tile";

        const container = document.querySelector(".main-video-container");
        if (container) container.appendChild(screenVideoEl);

        setBadge(badgeScreenShare, badgeShareLabel, badgeShareIcon, "Sharing Screen", "green", "ph ph-monitor-arrow-up");

        if (typeof UI_UPDATER !== 'undefined' && UI_UPDATER.addAuditAlert) {
            UI_UPDATER.addAuditAlert(
                "Screen share started",
                `${currentDisplayName} is now sharing their screen.`,
                "User action",
            );
        }

        screenStream.getVideoTracks()[0].addEventListener("ended", () => {
            toggleScreenShare();
        });
    } catch (err) {
        console.warn("Screen share cancelled or denied:", err.message);
        setBadge(badgeScreenShare, badgeShareLabel, badgeShareIcon, "Share Denied", "danger", "ph ph-monitor-arrow-up");
        setTimeout(() => {
            setBadge(badgeScreenShare, badgeShareLabel, badgeShareIcon, "Share Screen", "", "ph ph-monitor-arrow-up");
        }, 3000);
    }
}

if (badgeScreenShare) {
    badgeScreenShare.style.cursor = "pointer";
    badgeScreenShare.addEventListener("click", toggleScreenShare);
}

const btnScreenShare = document.getElementById("btn-screen-share");
if (btnScreenShare) {
    btnScreenShare.addEventListener("click", toggleScreenShare);
}

// ─── Meeting Ended Handler ──────────────────────────────────────────────────
function handleMeetingEnded(message) {
    console.log("[Meeting Ended] Cleaning up resources and notifying user:", message);
    
    // Stop all media tracks
    if (window.localStream) {
        window.localStream.getTracks().forEach((t) => t.stop());
        window.localStream = null;
    }
    if (typeof localStream !== "undefined" && localStream) {
        localStream.getTracks().forEach((t) => t.stop());
    }

    // Close peer connection
    if (networkMonitorInterval) {
        clearInterval(networkMonitorInterval);
        networkMonitorInterval = null;
    }
    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }
    updateNetworkBadge("Offline");

    // Stop proctoring and ML loops
    if (typeof stopMLProcessing === "function") {
        stopMLProcessing();
    }
    if (typeof sessionHeartbeatId !== "undefined" && sessionHeartbeatId) {
        clearInterval(sessionHeartbeatId);
    }

    // Clear video elements
    const mainVideo = document.getElementById("main-video");
    const localVideo = document.getElementById("local-video");
    const remoteVideo = document.getElementById("remote-video");
    const remotePip = document.getElementById("remote-video-pip");
    const remoteAudio = document.getElementById("remote-audio");
    if (mainVideo) { mainVideo.srcObject = null; mainVideo.style.background = "#0f172a"; }
    if (localVideo) { localVideo.srcObject = null; }
    if (remoteVideo) { remoteVideo.srcObject = null; }
    if (remotePip) { remotePip.style.display = "none"; }
    if (remoteAudio) { remoteAudio.srcObject = null; }

    localStorage.removeItem("role");
    localStorage.removeItem("displayName");

    // Display modal
    let modal = document.getElementById("interview-ended-modal");
    if (!modal) {
        modal = document.createElement("div");
        modal.id = "interview-ended-modal";
        modal.style.cssText = `
            position: fixed;
            top: 0; left: 0; right: 0; bottom: 0;
            background: rgba(15, 23, 42, 0.95);
            backdrop-filter: blur(12px);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 999999;
            font-family: 'Inter', sans-serif;
            color: #ffffff;
            padding: 20px;
        `;
        modal.innerHTML = `
            <div style="
                background: linear-gradient(135deg, #1e1b4b 0%, #312e81 100%);
                border: 1px solid rgba(255, 255, 255, 0.2);
                border-radius: 24px;
                padding: 40px;
                max-width: 480px;
                width: 100%;
                text-align: center;
                box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.7);
            ">
                <div style="font-size: 3.5rem; margin-bottom: 16px; color: #a5b4fc;">
                    <i class="ph-fill ph-check-circle"></i>
                </div>
                <h2 style="font-size: 1.8rem; font-weight: 700; margin: 0 0 12px 0;">Interview Concluded</h2>
                <p id="interview-ended-msg" style="color: #cbd5e1; font-size: 1.05rem; line-height: 1.6; margin-bottom: 28px;">
                    ${message || "The host has ended this interview session. Thank you for your participation."}
                </p>
                <button id="btn-return-home" style="
                    background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%);
                    color: white;
                    border: none;
                    padding: 14px 32px;
                    font-size: 1rem;
                    font-weight: 600;
                    border-radius: 12px;
                    cursor: pointer;
                    box-shadow: 0 10px 20px rgba(99, 102, 241, 0.4);
                ">
                    Return to Home (<span id="ended-countdown">5</span>s)
                </button>
            </div>
        `;
        document.body.appendChild(modal);

        let count = 5;
        const countdownEl = document.getElementById("ended-countdown");
        const interval = setInterval(() => {
            count--;
            if (countdownEl) countdownEl.textContent = count;
            if (count <= 0) {
                clearInterval(interval);
                window.location.replace("/");
            }
        }, 1000);

        document.getElementById("btn-return-home").onclick = () => {
            clearInterval(interval);
            window.location.replace("/");
        };
    } else {
        const msgEl = document.getElementById("interview-ended-msg");
        if (msgEl) msgEl.textContent = message;
        modal.style.display = "flex";
    }
}
window.handleMeetingEnded = handleMeetingEnded;

