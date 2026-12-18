// ─── Green Room Pre-Call Diagnostic & Device Setup ────────────────────────────
(function () {
    let greenRoomStream = null;
    let greenRoomAudioContext = null;
    let greenRoomAnalyser = null;
    let greenRoomAudioAnimId = null;
    let greenRoomActive = false;

    const modal = document.getElementById("green-room-modal");
    const videoPreview = document.getElementById("green-room-video");
    const camSelect = document.getElementById("green-room-cam-select");
    const micSelect = document.getElementById("green-room-mic-select");
    const audioBar = document.getElementById("green-room-audio-bar");
    const btnEnter = document.getElementById("btn-enter-meeting");
    const btnTestSound = document.getElementById("btn-test-sound");
    const soundStatus = document.getElementById("sound-test-status");
    const btnSetup = document.getElementById("btn-device-setup");

    function isCandidate() {
        const role = (typeof userRole !== "undefined" ? userRole : (window.userRole || "")).toLowerCase();
        return role === "candidate" || window.location.pathname.includes("/candidate_dashboard");
    }

    async function enumerateAvailableDevices() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
        try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (camSelect) camSelect.innerHTML = "";
            if (micSelect) micSelect.innerHTML = "";

            let camIndex = 1;
            let micIndex = 1;

            devices.forEach((dev) => {
                const opt = document.createElement("option");
                opt.value = dev.deviceId;
                if (dev.kind === "videoinput") {
                    opt.textContent = dev.label || `Camera ${camIndex++}`;
                    if (camSelect) camSelect.appendChild(opt);
                } else if (dev.kind === "audioinput") {
                    opt.textContent = dev.label || `Microphone ${micIndex++}`;
                    if (micSelect) micSelect.appendChild(opt);
                }
            });

            // Mark active tracks in selects
            if (greenRoomStream) {
                const vTrack = greenRoomStream.getVideoTracks()[0];
                if (vTrack && vTrack.getSettings) {
                    const sid = vTrack.getSettings().deviceId;
                    if (sid && camSelect) camSelect.value = sid;
                }
                const aTrack = greenRoomStream.getAudioTracks()[0];
                if (aTrack && aTrack.getSettings) {
                    const sid = aTrack.getSettings().deviceId;
                    if (sid && micSelect) micSelect.value = sid;
                }
            }
        } catch (err) {
            console.warn("[GreenRoom] Could not enumerate devices:", err);
        }
    }

    function startAudioVisualizer(stream) {
        try {
            if (greenRoomAudioContext) {
                greenRoomAudioContext.close().catch(() => {});
            }
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;

            greenRoomAudioContext = new AudioCtx();
            greenRoomAnalyser = greenRoomAudioContext.createAnalyser();
            greenRoomAnalyser.fftSize = 64;

            const source = greenRoomAudioContext.createMediaStreamSource(stream);
            source.connect(greenRoomAnalyser);

            const buffer = new Uint8Array(greenRoomAnalyser.frequencyBinCount);

            function draw() {
                if (!greenRoomActive) return;
                greenRoomAnalyser.getByteFrequencyData(buffer);
                let sum = 0;
                for (let i = 0; i < buffer.length; i++) {
                    sum += buffer[i];
                }
                const avg = sum / buffer.length;
                const pct = Math.min(100, Math.round((avg / 120) * 100));
                if (audioBar) {
                    audioBar.style.width = `${pct}%`;
                }
                greenRoomAudioAnimId = requestAnimationFrame(draw);
            }
            draw();
        } catch (err) {
            console.warn("[GreenRoom] Audio visualizer error:", err);
        }
    }

    async function initGreenRoomMedia(videoDeviceId = null, audioDeviceId = null) {
        try {
            if (greenRoomStream) {
                greenRoomStream.getTracks().forEach((t) => t.stop());
            }

            const constraints = {
                video: videoDeviceId
                    ? { deviceId: { exact: videoDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
                    : { width: { ideal: 1280 }, height: { ideal: 720 } },
                audio: audioDeviceId
                    ? { deviceId: { exact: audioDeviceId }, echoCancellation: true, noiseSuppression: true }
                    : { echoCancellation: true, noiseSuppression: true }
            };

            const stream = await navigator.mediaDevices.getUserMedia(constraints);
            greenRoomStream = stream;

            if (videoPreview) {
                videoPreview.srcObject = stream;
            }

            // Update UI indicators
            const diagCam = document.getElementById("diag-cam");
            if (diagCam) diagCam.classList.add("ready");
            const diagMic = document.getElementById("diag-mic");
            if (diagMic) diagMic.classList.add("ready");

            await enumerateAvailableDevices();
            startAudioVisualizer(stream);
        } catch (err) {
            console.error("[GreenRoom] Camera/Mic access failed:", err);
            const overlay = document.getElementById("green-room-video-status");
            if (overlay) {
                overlay.innerHTML = `<span class="dot red-dot" style="background:#ef4444;"></span> Permission Denied`;
            }
        }
    }

    function playTestSound() {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            const ctx = new AudioCtx();

            const osc = ctx.createOscillator();
            const gain = ctx.createGain();

            osc.type = "sine";
            // Two-tone chime: 523.25 Hz (C5) then 659.25 Hz (E5)
            osc.frequency.setValueAtTime(523.25, ctx.currentTime);
            osc.frequency.setValueAtTime(659.25, ctx.currentTime + 0.15);

            gain.gain.setValueAtTime(0.15, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.45);

            osc.connect(gain);
            gain.connect(ctx.destination);

            osc.start();
            osc.stop(ctx.currentTime + 0.45);

            if (soundStatus) {
                soundStatus.textContent = "Chime played ✓";
                setTimeout(() => {
                    if (soundStatus) soundStatus.textContent = "";
                }, 2500);
            }
        } catch (e) {
            console.warn("Sound test failed:", e);
        }
    }

    function openGreenRoom() {
        if (!modal) return;
        modal.style.display = "flex";
        greenRoomActive = true;
        initGreenRoomMedia();
    }

    function closeGreenRoom() {
        if (!modal) return;
        modal.style.display = "none";
        greenRoomActive = false;

        if (greenRoomAudioAnimId) {
            cancelAnimationFrame(greenRoomAudioAnimId);
            greenRoomAudioAnimId = null;
        }
        if (greenRoomAudioContext) {
            greenRoomAudioContext.close().catch(() => {});
            greenRoomAudioContext = null;
        }

        const meetingId = window.MEETING_ID || "";
        if (meetingId) {
            sessionStorage.setItem(`greenroom_passed_${meetingId}`, "1");
        }

        // Share the configured stream with main WebRTC pipeline
        if (greenRoomStream) {
            window.localStream = greenRoomStream;
            const mainVideo = document.getElementById("main-video");
            if (mainVideo && isCandidate()) {
                mainVideo.srcObject = greenRoomStream;
                mainVideo.play().catch(() => {});
            }
            window.dispatchEvent(
                new CustomEvent("greenroom_ready", { detail: { stream: greenRoomStream } })
            );
        }
    }

    // Event listeners
    if (camSelect) {
        camSelect.addEventListener("change", (e) => {
            initGreenRoomMedia(e.target.value, micSelect ? micSelect.value : null);
        });
    }

    if (micSelect) {
        micSelect.addEventListener("change", (e) => {
            initGreenRoomMedia(camSelect ? camSelect.value : null, e.target.value);
        });
    }

    if (btnTestSound) {
        btnTestSound.addEventListener("click", playTestSound);
    }

    if (btnEnter) {
        btnEnter.addEventListener("click", closeGreenRoom);
    }

    if (btnSetup) {
        btnSetup.addEventListener("click", openGreenRoom);
    }

    // Auto-launch Green Room for candidates on initial join (wait for privacy consent if shown)
    window.addEventListener("DOMContentLoaded", () => {
        const meetingId = window.MEETING_ID || "";
        const alreadyPassed = meetingId ? sessionStorage.getItem(`greenroom_passed_${meetingId}`) === "1" : false;

        if (!isCandidate() || alreadyPassed) return;

        const consentOpen = !!document.getElementById("privacy-consent-dialog");
        if (consentOpen) {
            window.addEventListener("privacy_consent_accepted", () => {
                openGreenRoom();
            }, { once: true });
        } else {
            openGreenRoom();
        }
    });

    // Expose helpers globally
    window.openGreenRoom = openGreenRoom;
    window.closeGreenRoom = closeGreenRoom;
})();
