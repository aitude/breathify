let audioContext = null;
let analyser = null;
let microphone = null;
let dataArray = null;
let isRecording = false;
let animationId = null;
let startTime = null;
let currentPosition = 0;
let totalDistance = 1200;
let breathHistory = [];

function start() {
    console.log("Start");
    if (!isRecording) {
        startMicrophone();
    }
}
function pause() {
    console.log("Pause");
    if (isRecording) {
        stopMicrophone();
    }
}
function reset() {
    console.log("Reset");
    stopMicrophone();
    currentPosition = 0;
    updatePosition();
    updateStats();
}

async function startMicrophone() {
    try {
        // Request microphone access
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false
            }
        });

        // Create audio context
        audioContext = new (window.AudioContext || window.webkitAudioContext)();
        analyser = audioContext.createAnalyser();
        microphone = audioContext.createMediaStreamSource(stream);

        // Configure analyser
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.8;
        dataArray = new Uint8Array(analyser.frequencyBinCount);

        // Connect microphone to analyser
        microphone.connect(analyser);

        isRecording = true;
        startTime = Date.now();
        analyzeAudio();

    } catch (error) {
        console.error('Error accessing microphone:', error);
        alert('Could not access microphone. Please check permissions.');
    }
}

function stopMicrophone() {
    isRecording = false;

    if (animationId) {
        cancelAnimationFrame(animationId);
    }

    if (microphone) {
        microphone.disconnect();
    }

    if (audioContext) {
        audioContext.close();
    }
}

   /**
    * Check if current audio frame is breath (exhale) or vowel ("aah")
    * Uses only Web Audio API AnalyserNode data.
    *
    * @param {AnalyserNode} analyser - configured analyser (e.g., fftSize=2048, smoothingTimeConstant ~0.7)
    * @param {Object} opts - optional thresholds/tuning
    * @returns {{
   *   label: 'breath'|'vowel'|'silence',
   *   confidence: number, // 0..1
   *   features: {
   *     rms: number,
   *     zcr: number,
   *     centroidHz: number,
   *     flatness: number,
   *     hnrDb: number,
   *     formantPeaksHz: number[]
   *   }
   * }}
   */
   function soundAnalysis(analyser, opts = {}) {
       const ctx = analyser.context;
       const sampleRate = ctx.sampleRate;

       // ---- Buffers ----
       const fftSize = analyser.fftSize;            // e.g., 2048
       const freqBins = fftSize / 2;                // N/2
       const timeBuf = new Uint8Array(fftSize);
       const freqBuf = new Uint8Array(freqBins);

       analyser.getByteTimeDomainData(timeBuf);
       analyser.getByteFrequencyData(freqBuf);

       // ---- Helpers ----
       const toFloat = (v) => (v - 128) / 128; // normalize to [-1, +1]
       const binHz = (bin) => bin * (sampleRate / 2) / freqBins;

       // RMS (loudness)
       let sum2 = 0;
       for (let i = 0; i < fftSize; i++) {
           const x = toFloat(timeBuf[i]);
           sum2 += x * x;
       }
       const rms = Math.sqrt(sum2 / fftSize);

       // Silence gate
       const rmsSilence = opts.rmsSilence ?? 0.015; // tweak if needed
       if (rms < rmsSilence) {
           return {
               label: 'silence',
               confidence: 1,
               features: { rms, zcr: 0, centroidHz: 0, flatness: 0, hnrDb: 0, formantPeaksHz: [] }
           };
       }

       // ZCR (zero-crossing rate)
       let crossings = 0;
       let prev = toFloat(timeBuf[0]);
       for (let i = 1; i < fftSize; i++) {
           const cur = toFloat(timeBuf[i]);
           if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) crossings++;
           prev = cur;
       }
       const zcr = crossings / (fftSize - 1); // ~crossings per sample

       // Convert freq magnitudes to linear floats
       // (freqBuf is 0..255 approx magnitude)
       const mags = new Float32Array(freqBins);
       let sumMag = 0;
       for (let k = 0; k < freqBins; k++) {
           const m = Math.max(1e-6, freqBuf[k]); // avoid zeros
           mags[k] = m;
           sumMag += m;
       }

       // Spectral centroid (Hz)
       let num = 0;
       for (let k = 0; k < freqBins; k++) num += mags[k] * binHz(k);
       const centroidHz = num / Math.max(1e-9, sumMag);

       // Spectral flatness = geometricMean / arithmeticMean
       let logSum = 0;
       for (let k = 0; k < freqBins; k++) logSum += Math.log(mags[k]);
       const geoMean = Math.exp(logSum / freqBins);
       const ariMean = sumMag / freqBins;
       const flatness = geoMean / Math.max(1e-12, ariMean);

       // HNR proxy (very simple):
       // Peak magnitude vs median magnitude in 100–4000 Hz band
       const loHz = 100, hiHz = 4000;
       const loBin = Math.max(1, Math.floor(loHz / (sampleRate / 2) * freqBins));
       const hiBin = Math.min(freqBins - 1, Math.ceil(hiHz / (sampleRate / 2) * freqBins));
       let peakMag = 0, peakBin = loBin;
       const window = [];
       for (let k = loBin; k <= hiBin; k++) {
           const m = mags[k];
           if (m > peakMag) { peakMag = m; peakBin = k; }
           window.push(m);
       }
       window.sort((a, b) => a - b);
       const medianMag = window.length ? window[Math.floor(window.length / 2)] : 1e-6;
       const hnrDb = 20 * Math.log10((peakMag + 1e-6) / (medianMag + 1e-6));

       // Formant-like peaks: count prominent peaks in 300–3500 Hz
       function findProminentPeaks(minHz = 300, maxHz = 3500, minDbOverFloor = 6, minSeparationHz = 200) {
           const start = Math.max(1, Math.floor(minHz / (sampleRate / 2) * freqBins));
           const end = Math.min(freqBins - 2, Math.ceil(maxHz / (sampleRate / 2) * freqBins));
           const floor = medianMag + 1e-6;
           const minLinRatio = Math.pow(10, minDbOverFloor / 20);
           const peaks = [];
           for (let k = start; k <= end; k++) {
               const m = mags[k], mL = mags[k - 1], mR = mags[k + 1];
               if (m > mL && m > mR && m / floor >= minLinRatio) {
                   const hz = binHz(k);
                   // Enforce separation
                   if (peaks.length === 0 || Math.abs(hz - peaks[peaks.length - 1]) >= minSeparationHz) {
                       peaks.push(hz);
                   }
               }
           }
           return peaks;
       }
       const formantPeaksHz = findProminentPeaks(
           opts.formantMinHz ?? 300,
           opts.formantMaxHz ?? 3500,
           opts.formantMinDb ?? 6,
           opts.formantSepHz ?? 200
       );

       // ---- Decision logic ----
       // Breath (noise-like): higher ZCR, higher flatness, higher centroid, low HNR, few/no formant peaks
       // Vowel (voiced): lower ZCR, lower flatness, lower centroid, higher HNR, >=2 formant-like peaks
       const th = {
           zcrBreathMin: opts.zcrBreathMin ?? 0.08,       // breath likely if zcr >= this
           zcrVowelMax: opts.zcrVowelMax ?? 0.06,       // vowel likely if zcr <= this
           flatBreathMin: opts.flatBreathMin ?? 0.5,
           flatVowelMax: opts.flatVowelMax ?? 0.4,
           centBreathHz: opts.centBreathHz ?? 2000,
           centVowelHz: opts.centVowelHz ?? 1800,
           hnrVowelDb: opts.hnrVowelDb ?? 8,          // vowel likely if HNR >= this
           hnrBreathDb: opts.hnrBreathDb ?? 5,          // breath likely if HNR <= this
           formantCountForVowel: opts.formantCountForVowel ?? 2
       };

       // Score votes
       let breathVotes = 0, vowelVotes = 0;
       if (zcr >= th.zcrBreathMin) breathVotes++; else if (zcr <= th.zcrVowelMax) vowelVotes++;
       if (flatness >= th.flatBreathMin) breathVotes++; else if (flatness <= th.flatVowelMax) vowelVotes++;
       if (centroidHz >= th.centBreathHz) breathVotes++; else if (centroidHz <= th.centVowelHz) vowelVotes++;
       if (hnrDb <= th.hnrBreathDb) breathVotes++; else if (hnrDb >= th.hnrVowelDb) vowelVotes++;
       if (formantPeaksHz.length >= th.formantCountForVowel) vowelVotes++; else breathVotes++;

       const totalVotes = breathVotes + vowelVotes;
       let label = 'breath';
       if (vowelVotes > breathVotes) label = 'vowel';

       const confidence = totalVotes ? Math.abs(vowelVotes - breathVotes) / totalVotes : 0.5;

       return {
           label,
           confidence: Number(confidence.toFixed(2)),
           features: {
               rms: Number(rms.toFixed(4)),
               zcr: Number(zcr.toFixed(4)),
               centroidHz: Math.round(centroidHz),
               flatness: Number(flatness.toFixed(3)),
               hnrDb: Number(hnrDb.toFixed(1)),
               formantPeaksHz: formantPeaksHz.map(hz => Math.round(hz))
           }
       };
   }

function analyzeAudio() {
    if (!isRecording) return;

    analyser.getByteFrequencyData(dataArray);
    const soundProfile = soundAnalysis(analyser, dataArray);
    // Calculate average volume
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) {
        sum += dataArray[i];
    }
    const average = sum / dataArray.length;
    const volume = (average / 255) * 100;

    // Move the start point based on breath intensity
    // Map volume (0-100) to position (0 to totalDistance)
    const breathIntensity = Math.min(volume / 100, 1); // Normalize to 0-1
    // Helper function to determine if the current audio data is likely a breath
    // Uses sudden increase, loudness threshold, and short-term history

    const BREATH_HISTORY_LENGTH = 48; // ~16 frames (~260ms at 60fps)
    const BREATH_VOLUME_THRESHOLD = 25; // Minimum volume to consider as breath
    const BREATH_SUDDEN_KICK = 15; // Minimum sudden increase to consider as breath
    const BREATH_CONTINUOUS_COUNT = 48; // How many of last N frames must be above threshold

 

    function checkContinuousLoudness(currentVolume) {
        // Explaining the continuous loudness: We are checking if the current volume is greater than the BREATH_VOLUME_THRESHOLD threshold for the BREATH_CONTINUOUS_COUNT number of times.
        // If the condition is met, then we consider it as a breath.
        const countAbove = breathHistory.filter(v => v > BREATH_VOLUME_THRESHOLD).length;
        if (countAbove >= BREATH_CONTINUOUS_COUNT) {
            return true;
        }
    }
    function isBreath(currentVolume) {
        // Explaining the isBreath function: We are checking if the current volume is likely a breath by checking the sudden kick and the continuous loudness.
        // If either of the conditions are met, then we consider it as a breath.
        // Add current volume to history
        breathHistory.push(currentVolume);
        if (breathHistory.length > BREATH_HISTORY_LENGTH) {
            breathHistory.shift();
        }

        // Continuous loudness: count how many of last N frames are above threshold
        if (checkContinuousLoudness(currentVolume) && soundProfile.label === 'breath') {
            console.log(soundProfile);
            return true;
        }

        // Otherwise, not a breath
        return false;
    }

    // Only move if isBreath returns true
    if (isBreath(volume)) {
        const movement = breathIntensity * 5; // Adjust sensitivity
        currentPosition = Math.min(currentPosition + movement, totalDistance);
        updatePosition();
        updateStats();
    }


    // Continue analyzing
    animationId = requestAnimationFrame(() => analyzeAudio());
}

function updatePosition() {
    const startPoint = document.querySelector('.start-point');
    startPoint.style.left = currentPosition + 'px';
}

function updateStats() {
    const totalTime = startTime ? Math.floor((Date.now() - startTime) / 1000) : 0;
    const distanceToEnd = totalDistance - currentPosition;

    document.getElementById('total-distance').textContent = totalDistance;
    document.getElementById('current-position').textContent = Math.floor(currentPosition);
    document.getElementById('distance-to-end').textContent = Math.floor(distanceToEnd);
    document.getElementById('total-time').textContent = totalTime;
}
