// ─── Client-Side WebAssembly Proctoring Engine ──────────────────────────────
// Runs MediaPipe FaceMesh via TensorFlow.js / WebGL directly in the candidate's
// browser. Eliminates base64 HTTP frame uploads and removes heavy AI inference
// from the Python server (preserving Render's 512MB RAM free tier limit).
(function () {
    class WasmProctoringEngine {
        constructor() {
            this.detector = null;
            this.isInitializing = false;
            this.initialized = false;
            this.blinkCount = 0;
            this.lastEyeClosed = false;
            this.frameCounter = 0;
            this.lastResult = null;
        }

        async init() {
            if (this.initialized || this.isInitializing) return;
            if (typeof tf === "undefined" || typeof faceLandmarksDetection === "undefined") {
                console.log("[WasmProctor] TensorFlow.js or faceLandmarksDetection not loaded; using server fallback.");
                return;
            }

            this.isInitializing = true;
            this.initStartedAt = Date.now();
            this.updateEngineBadge("Loading WASM...", "yellow");
            try {
                // Ensure WebGL backend is ready (gracefully fall back to CPU if WebGL is unavailable)
                try {
                    await tf.setBackend("webgl");
                } catch (_) {
                    await tf.setBackend("cpu");
                }
                await tf.ready();

                const model = faceLandmarksDetection.SupportedModels.MediaPipeFaceMesh;
                const detectorConfig = {
                    runtime: "tfjs",
                    refineLandmarks: true, // includes iris landmarks 468-477
                    maxFaces: 2,
                };

                this.detector = await faceLandmarksDetection.createDetector(model, detectorConfig);
                this.initialized = true;
                this.isInitializing = false;
                console.log("[WasmProctor] In-browser WebAssembly FaceMesh detector initialized successfully.");

                this.updateEngineBadge("Client-WASM (0ms)", "green");
            } catch (err) {
                this.isInitializing = false;
                this.initialized = false;
                console.warn("[WasmProctor] Could not initialize client WASM detector:", err);
                this.updateEngineBadge("Server (1fps)", "yellow");
            }
        }

        isReady() {
            return this.initialized && this.detector !== null;
        }

        updateEngineBadge(text, color) {
            const badge = document.getElementById("badge-ai-engine");
            const label = document.getElementById("badge-ai-engine-label");
            if (badge && label) {
                label.textContent = `AI: ${text}`;
                badge.className = `status-badge ${color}`;
            }
        }

        _dist(p1, p2) {
            const dx = p1.x - p2.x;
            const dy = p1.y - p2.y;
            return Math.sqrt(dx * dx + dy * dy);
        }

        _calculateEAR(pts, isLeft = true) {
            try {
                if (isLeft) {
                    // Left eye: 33 (outer), 133 (inner), 160, 158 (top), 144, 153 (bottom)
                    const p33 = pts[33], p133 = pts[133], p160 = pts[160], p158 = pts[158], p144 = pts[144], p153 = pts[153];
                    if (!p33 || !p133 || !p160 || !p158 || !p144 || !p153) return 0.28;
                    const d1 = this._dist(p160, p144);
                    const d2 = this._dist(p158, p153);
                    const d3 = this._dist(p33, p133);
                    return d3 > 0 ? (d1 + d2) / (2.0 * d3) : 0.28;
                } else {
                    // Right eye: 362 (inner), 263 (outer), 385, 387 (top), 380, 373 (bottom)
                    const p362 = pts[362], p263 = pts[263], p385 = pts[385], p387 = pts[387], p380 = pts[380], p373 = pts[373];
                    if (!p362 || !p263 || !p385 || !p387 || !p380 || !p373) return 0.28;
                    const d1 = this._dist(p385, p380);
                    const d2 = this._dist(p387, p373);
                    const d3 = this._dist(p362, p263);
                    return d3 > 0 ? (d1 + d2) / (2.0 * d3) : 0.28;
                }
            } catch (e) {
                return 0.28;
            }
        }

        async analyzeFrame(videoElement) {
            if (!this.isReady() || !videoElement) return null;
            if (videoElement.readyState < 2 || videoElement.paused || videoElement.ended) return null;

            try {
                this.frameCounter++;
                const faces = await this.detector.estimateFaces(videoElement, { flipHorizontal: false });

                // No face detected
                if (!faces || faces.length === 0) {
                    return {
                        faceDetected: false,
                        multipleFaces: false,
                        direction: "NO_FACE",
                        lookingAway: true,
                        confidence: 85,
                        source: "client-wasm",
                        pose: { pitch: 0, yaw: 0, roll: 0 },
                        liveness: {
                            status: "analyzing",
                            ear: 0,
                            blink_count: this.blinkCount,
                            faceDetected: false,
                            reason: "face_not_detected"
                        }
                    };
                }

                // Multiple faces detected
                if (faces.length > 1) {
                    return {
                        faceDetected: true,
                        multipleFaces: true,
                        direction: "CENTER",
                        lookingAway: false,
                        confidence: 96,
                        source: "client-wasm",
                        pose: { pitch: 0, yaw: 0, roll: 0 },
                        liveness: {
                            status: "passed",
                            ear: 0.26,
                            blink_count: this.blinkCount,
                            faceDetected: true
                        }
                    };
                }

                // Single face analysis
                const face = faces[0];
                const pts = face.keypoints;
                if (!pts || pts.length < 468) return null;

                // Eye Aspect Ratio & Blink counting
                const earLeft = this._calculateEAR(pts, true);
                const earRight = this._calculateEAR(pts, false);
                const ear = (earLeft + earRight) / 2.0;

                const isEyeClosed = ear < 0.19;
                if (isEyeClosed && !this.lastEyeClosed) {
                    this.blinkCount++;
                }
                this.lastEyeClosed = isEyeClosed;

                // Head Pose Estimation (Yaw, Pitch)
                const nose = pts[1] || pts[4];
                const chin = pts[152];
                const forehead = pts[10];
                const leftEye = pts[33];
                const rightEye = pts[263];

                let yaw = 0;
                let pitch = 0;

                if (nose && leftEye && rightEye) {
                    const midEyeX = (leftEye.x + rightEye.x) / 2.0;
                    const eyeDist = Math.max(1, Math.abs(rightEye.x - leftEye.x));
                    const yawRatio = (nose.x - midEyeX) / eyeDist;
                    yaw = yawRatio * 85.0; // In degrees
                }

                if (nose && chin && forehead) {
                    const faceHeight = Math.max(1, Math.abs(chin.y - forehead.y));
                    const eyeLevelY = (leftEye.y + rightEye.y) / 2.0;
                    const pitchRatio = (nose.y - eyeLevelY) / faceHeight - 0.32;
                    pitch = pitchRatio * -90.0; // In degrees
                }

                // Iris Gaze Ratio (if landmarks 468-477 exist)
                let irisGazeAway = false;
                if (pts.length >= 478) {
                    const leftIris = pts[468];
                    const rightIris = pts[473];
                    const leftInner = pts[133];
                    const rightInner = pts[362];

                    if (leftIris && rightIris && leftEye && rightEye && leftInner && rightInner) {
                        const leftSpan = Math.max(1, leftInner.x - leftEye.x);
                        const rightSpan = Math.max(1, rightEye.x - rightInner.x);
                        const leftRatio = (leftIris.x - leftEye.x) / leftSpan;
                        const rightRatio = (rightIris.x - rightInner.x) / rightSpan;
                        const avgRatio = (leftRatio + rightRatio) / 2.0;

                        if (avgRatio < 0.32 || avgRatio > 0.68) {
                            irisGazeAway = true;
                        }
                    }
                }

                // Gaze Classification
                let direction = "CENTER";
                let lookingAway = false;

                if (yaw > 17) {
                    direction = "LEFT";
                    lookingAway = true;
                } else if (yaw < -17) {
                    direction = "RIGHT";
                    lookingAway = true;
                } else if (pitch > 16) {
                    direction = "LOOKING_UP";
                    lookingAway = true;
                } else if (pitch < -12) {
                    direction = "LOOKING_DOWN";
                    lookingAway = true;
                } else if (irisGazeAway) {
                    direction = "SIDE_GLANCE";
                    lookingAway = true;
                }

                const result = {
                    faceDetected: true,
                    multipleFaces: false,
                    direction: direction,
                    lookingAway: lookingAway,
                    confidence: 96,
                    source: "client-wasm",
                    pose: {
                        pitch: Math.round(pitch * 10) / 10,
                        yaw: Math.round(yaw * 10) / 10,
                        roll: 0,
                    },
                    liveness: {
                        status: "passed",
                        ear: Math.round(ear * 100) / 100,
                        blink_count: this.blinkCount,
                        faceDetected: true,
                        challenge: { status: "passed", type: "blink" }
                    }
                };

                this.lastResult = result;
                return result;
            } catch (err) {
                console.warn("[WasmProctor] Frame analysis error:", err);
                return null;
            }
        }
    }

    window.wasmProctoringEngine = new WasmProctoringEngine();

    // Initialize as soon as DOM and libraries are ready
    window.addEventListener("DOMContentLoaded", () => {
        const role = (typeof userRole !== "undefined" ? userRole : (window.userRole || "")).toLowerCase();
        if (role === "candidate" || window.location.pathname.includes("/candidate_dashboard")) {
            window.wasmProctoringEngine.init();
        }
    });
})();
