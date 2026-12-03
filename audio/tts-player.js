/* ==========================================================================
   VSTEP SPEAKING NEURAL TTS PLAYER (Andrew Multilingual Neural MP3 + Fallback)
   Handles both main "Nghe đọc mẫu" buttons and Cat-Paw suggestion phrases.
   ========================================================================== */
(function () {
    "use strict";

    // Resolve base URL of the /audio/ directory regardless of hosting subpath
    const AUDIO_BASE_URL = (function () {
        try {
            const cur = document.currentScript && document.currentScript.src;
            if (cur) {
                return cur.replace(/tts-player\.js(\?.*)?$/, "");
            }
        } catch (e) {}
        return "../audio/";
    })();

    let activeAudio = null;
    let activeBtn = null;
    let activeBtnType = null; // "ans" | "fw"

    function normalizeText(str) {
        return (str || "")
            .replace(/\u00a0/g, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    function resetActiveUI() {
        if (!activeBtn) return;
        if (activeBtnType === "ans") {
            activeBtn.innerHTML = '<i class="fa-solid fa-volume-high"></i> Nghe đọc mẫu';
            activeBtn.classList.remove("playing");
        } else if (activeBtnType === "fw") {
            activeBtn.innerHTML = '<i class="fa-solid fa-volume-high"></i>';
            activeBtn.classList.remove("playing");
            const optRow = activeBtn.closest(".fw-opt");
            if (optRow) optRow.classList.remove("fw-opt-playing");
        }
        activeBtn = null;
        activeBtnType = null;
    }

    function stopAllAudio() {
        if (activeAudio) {
            try {
                activeAudio.pause();
                activeAudio.currentTime = 0;
                activeAudio.onended = null;
                activeAudio.onerror = null;
            } catch (e) {}
            activeAudio = null;
        }
        if (window.speechSynthesis && window.speechSynthesis.speaking) {
            try {
                window.speechSynthesis.cancel();
            } catch (e) {}
        }
        resetActiveUI();
    }

    function pickNaturalFallbackVoice() {
        if (!window.speechSynthesis) return null;
        const voices = window.speechSynthesis.getVoices() || [];
        const preferred = [
            "Microsoft Andrew",
            "Microsoft Guy",
            "Google US English",
            "Alex",
            "Daniel",
            "Samantha"
        ];
        for (const name of preferred) {
            const v = voices.find((item) => item.name && item.name.includes(name));
            if (v) return v;
        }
        return (
            voices.find((v) => v.lang && (v.lang.startsWith("en-US") || v.lang.startsWith("en-GB"))) ||
            voices[0] ||
            null
        );
    }

    function speakFallback(text, btn, type) {
        if (!window.speechSynthesis) {
            resetActiveUI();
            return;
        }
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = "en-US";
        utter.rate = 0.96;
        utter.pitch = 1.0; // Natural pitch (no robotic shift)
        const voice = pickNaturalFallbackVoice();
        if (voice) utter.voice = voice;

        utter.onend = function () {
            if (activeBtn === btn) resetActiveUI();
        };
        utter.onerror = function () {
            if (activeBtn === btn) resetActiveUI();
        };
        window.speechSynthesis.speak(utter);
    }

    function setPlayingUI(btn, type) {
        activeBtn = btn;
        activeBtnType = type;
        if (type === "ans") {
            btn.innerHTML = '<i class="fa-solid fa-stop"></i> Dừng đọc';
            btn.classList.add("playing");
        } else if (type === "fw") {
            btn.innerHTML = '<i class="fa-solid fa-stop"></i>';
            btn.classList.add("playing");
            const optRow = btn.closest(".fw-opt");
            if (optRow) optRow.classList.add("fw-opt-playing");
        }
    }

    function playNeuralAudio(text, btn, type) {
        const wasSame = activeBtn === btn;
        stopAllAudio();
        if (wasSame) return;

        const norm = normalizeText(text);
        if (!norm) return;

        const manifest = window.VSTEP_AUDIO_MANIFEST || {};
        const relPath =
            type === "fw"
                ? (manifest.fw && manifest.fw[norm]) || (manifest.ans && manifest.ans[norm])
                : (manifest.ans && manifest.ans[norm]) || (manifest.fw && manifest.fw[norm]);

        setPlayingUI(btn, type);

        if (!relPath) {
            speakFallback(norm, btn, type);
            return;
        }

        const audio = new Audio(AUDIO_BASE_URL + relPath);
        audio.preload = "auto";
        activeAudio = audio;

        audio.onended = function () {
            if (activeBtn === btn) {
                activeAudio = null;
                resetActiveUI();
            }
        };
        audio.onerror = function () {
            if (activeBtn === btn) {
                activeAudio = null;
                speakFallback(norm, btn, type);
            }
        };

        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(function () {
                if (activeBtn === btn) {
                    activeAudio = null;
                    speakFallback(norm, btn, type);
                }
            });
        }
    }

    // Override global playTTS(btn) for all main "Nghe đọc mẫu" buttons
    window.playTTS = function (btn) {
        if (!btn) return;
        const levelBox = btn.closest(".sol-level-box");
        if (!levelBox) return;
        const contentDiv = levelBox.querySelector(".level-content");
        if (!contentDiv) return;

        let textToRead = "";
        Array.from(contentDiv.childNodes).forEach(function (node) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                if (
                    node.classList.contains("translation-toggle") ||
                    node.classList.contains("translation-text") ||
                    node.classList.contains("framework-toggle") ||
                    node.classList.contains("framework-box") ||
                    node.classList.contains("tts-play-btn") ||
                    node.classList.contains("fw-tts-btn")
                ) {
                    return;
                }
            }
            if (node.textContent) {
                textToRead += node.textContent;
            }
        });

        playNeuralAudio(textToRead, btn, "ans");
    };

    // Inject natural-voice speaker buttons into every Cat-Paw suggestion line (.fw-opt)
    function enhanceFrameworkSuggestions() {
        const optRows = document.querySelectorAll(".framework-box ul li .fw-opt");
        optRows.forEach(function (optRow) {
            if (optRow.querySelector(".fw-tts-btn")) return;
            const em = optRow.querySelector("em");
            if (!em) return;

            const phrase = normalizeText(em.textContent);
            if (!phrase) return;

            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "fw-tts-btn";
            btn.setAttribute("aria-label", "Nghe phát âm: " + phrase);
            btn.title = "Nghe phát âm giọng mẫu";
            btn.innerHTML = '<i class="fa-solid fa-volume-high"></i>';

            btn.addEventListener("click", function (e) {
                e.preventDefault();
                e.stopPropagation();
                playNeuralAudio(phrase, btn, "fw");
            });

            em.style.cursor = "pointer";
            em.title = "Bấm để nghe phát âm";
            em.addEventListener("click", function (e) {
                e.preventDefault();
                e.stopPropagation();
                playNeuralAudio(phrase, btn, "fw");
            });

            optRow.insertBefore(btn, em);
        });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", enhanceFrameworkSuggestions);
    } else {
        enhanceFrameworkSuggestions();
    }
})();
