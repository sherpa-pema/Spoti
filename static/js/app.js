import { SpotiDB } from './db.js';
import { escapeHtml, sanitizeImageUrl, safeUrl, withAuthTokenForProxyUrl, showToast } from './modules/utils.js';

    function resetViewportScroll() {
      try {
        window.scrollTo(0, 0);
        document.body.scrollTop = 0;
        if (document.documentElement) {
          document.documentElement.scrollTop = 0;
        }
        // If iOS WebKit zoomed the visual viewport, gently restore default scale
        if (window.visualViewport && window.visualViewport.scale > 1.01) {
          const metaViewport = document.querySelector('meta[name="viewport"]');
          if (metaViewport) {
            metaViewport.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
          }
        }
      } catch (e) {}
    }

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (window.visualViewport.scale > 1.05) {
          resetViewportScroll();
        }
      }, { passive: true });
    }

    const FALLBACK_THUMB_SVG = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><rect width="64" height="64" fill="#141417"/><path d="M26 42V22l18-4v20" stroke="#71717A" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="22" cy="42" r="4" stroke="#71717A" stroke-width="2.5"/><circle cx="40" cy="38" r="4" stroke="#71717A" stroke-width="2.5"/></svg>');

    // Bounded in-memory track registry preventing inline HTML injection and memory leaks in long sessions
    const MAX_TRACK_REGISTRY_SIZE = 800;
    const trackRegistry = new Map();

    function registerTrack(t) {
      if (!t || !t.id) return null;
      const tid = String(t.id);
      if (trackRegistry.has(tid)) {
        trackRegistry.delete(tid); // Refresh recency for LRU
      } else if (trackRegistry.size >= MAX_TRACK_REGISTRY_SIZE) {
        // Evict oldest entry (first item in Map key iterator)
        const oldestKey = trackRegistry.keys().next().value;
        if (oldestKey !== undefined) {
          trackRegistry.delete(oldestKey);
        }
      }
      trackRegistry.set(tid, t);
      return tid;
    }

    function getTrackFromRegistry(tid) {
      const key = String(tid);
      const val = trackRegistry.get(key);
      if (val !== undefined) {
        // Refresh recency on access
        trackRegistry.delete(key);
        trackRegistry.set(key, val);
      }
      return val;
    }

    function escapeQuotes(str) {
      if (!str) return '';
      return String(str)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '&quot;');
    }

    function escapeTrackObj(t) {
      if (!t) return '{}';
      registerTrack(t);
      const copy = {
        id: String(t.id || ''),
        title: String(t.title || ''),
        artist: String(t.artist || ''),
        duration: String(t.duration || ''),
        thumbnail: sanitizeImageUrl(t.thumbnail),
        album: String(t.album || '')
      };
      return JSON.stringify(copy)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    // Delegated global click handler for track action buttons using trackRegistry
    document.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const tid = btn.getAttribute('data-track-id');
      if (!action) return;

      event.stopPropagation();

      const track = tid ? (getTrackFromRegistry(tid) || { id: tid }) : null;

      switch (action) {
        case 'context-menu':
          if (track) openTrackContextMenu(track);
          break;
        case 'prompt-download':
          if (track) promptDownloadTrack(track);
          break;
        case 'toggle-like':
          if (track) toggleLikeTrack(track, event);
          break;
        case 'save-offline':
          if (track) downloadSingleTrack(track.id, track.title || '', track.artist || '', track.thumbnail || '');
          break;
        case 'add-to-playlist':
          if (track) promptAddToPlaylist(track);
          break;
        case 'delete-offline':
          if (track) deleteOfflineTrack(track.id, track.title || '');
          break;
        case 'remove-from-playlist': {
          const pid = btn.getAttribute('data-playlist-id');
          if (pid && tid) removeTrackFromCustomPlaylist(pid, tid, event);
          break;
        }
        case 'remove-from-queue': {
          const qIdx = parseInt(btn.getAttribute('data-queue-idx'), 10);
          if (!isNaN(qIdx)) removeFromQueue(qIdx, event);
          break;
        }
        case 'play-next':
          if (track) playTrackNext(track);
          break;
      }
    });

    const audio = document.getElementById('audio-engine');
    const preloadAudio = document.getElementById('spoti-preload-engine');
    let currentTrack = null;
    let queue = [];
    let queueIndex = -1;
    let isPlaying = false;
    let isSeeking = false;
    let isShuffle = false;
    let shuffledQueueIndices = [];
    let shufflePointer = -1;
    let currentTrackLoadSeq = 0;
    let preloadedTrackCache = {};
    let preloadTimer = null;
    let isPlaybackBuffering = false;
    let repeatMode = 0; // 0: none, 1: all, 2: one
    let currentSearchFilter = 'songs';
    let activeTab = 'home';
    const tabScrollPositions = { home: 0, search: 0, library: 0, playlist: 0 };
    let librarySubtab = 'playlists';
    let activePlaylistId = null;
    let activePlaylistIsUser = false;
    let userPlaylistsCache = [];
    let trackPendingAddToPlaylist = null;
    let currentUser = null;
    try {
      const cachedUser = localStorage.getItem('spoti_user');
      if (cachedUser) currentUser = JSON.parse(cachedUser);
    } catch (e) {}
    let userLikedTrackIds = new Set();
    let currentBlobUrl = null;
    let offlineTrackIdSet = new Set();

    // -------------------------------------------------------------
    // Milestone 3 State: Lyrics, Sleep Timer, Playback Speed
    // -------------------------------------------------------------
    let isLyricsViewOpen = false;
    let activeLyricsTrackId = null;
    let currentLyricsData = null; // { synced: boolean, lines: [] }
    let currentActiveLyricIdx = -1;
    let sleepTimerMode = 0; // 0: off, 15, 30, 45, 60, or 'track'
    let sleepTimerRemainingSecs = 0;
    let sleepTimerInterval = null;
    let playbackSpeed = 1.0;
    try {
      const savedSpeed = parseFloat(localStorage.getItem('spoti_speed'));
      if (!isNaN(savedSpeed) && savedSpeed > 0) playbackSpeed = savedSpeed;
    } catch(e) {}

    // -------------------------------------------------------------
    // Context Actions Menu & Queue 2.0 Engine (Milestone 4)
    // -------------------------------------------------------------
    let trackPendingContext = null;

    function openTrackContextMenu(track) {
      if (!track) return;
      triggerHaptic('light');
      trackPendingContext = track;

      const modal = document.getElementById('track-context-modal');
      const thumbEl = document.getElementById('ctx-track-thumb');
      const titleEl = document.getElementById('ctx-track-title');
      const artistEl = document.getElementById('ctx-track-artist');
      const likeIcon = document.getElementById('ctx-like-icon');
      const likeLabel = document.getElementById('ctx-like-label');

      if (thumbEl) thumbEl.src = track.thumbnail || '/static/icon.png';
      if (titleEl) titleEl.innerText = track.title || 'Unknown Title';
      if (artistEl) artistEl.innerText = track.artist || 'Unknown Artist';

      const isLiked = userLikedTrackIds.has(track.id);
      if (likeIcon && likeLabel) {
        likeIcon.innerHTML = isLiked
          ? '<svg class="w-4 h-4 text-rose-500 fill-current" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>'
          : '<svg class="w-4 h-4 text-rose-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>';
        likeLabel.innerText = isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs';
      }

      if (modal) modal.classList.remove('hidden');
    }

    function closeTrackContextMenu() {
      const modal = document.getElementById('track-context-modal');
      if (modal) modal.classList.add('hidden');
      trackPendingContext = null;
    }

    function executeCtxPlayNext() {
      if (!trackPendingContext) return;
      const t = trackPendingContext;
      closeTrackContextMenu();
      playTrackNext(t);
    }

    function executeCtxAddToQueue() {
      if (!trackPendingContext) return;
      const t = trackPendingContext;
      closeTrackContextMenu();
      addTrackToQueue(t);
    }

    function executeCtxDownloadPlaylist() {
      if (!trackPendingContext) return;
      const t = trackPendingContext;
      closeTrackContextMenu();
      promptDownloadTrack(t);
    }

    function executeCtxToggleLike() {
      if (!trackPendingContext) return;
      const t = trackPendingContext;
      closeTrackContextMenu();
      toggleLikeTrack(t);
    }

    function executeCtxShare() {
      if (!trackPendingContext) return;
      const t = trackPendingContext;
      closeTrackContextMenu();
      shareTrack(t);
    }

    function playTrackNext(track) {
      triggerHaptic('medium');
      const taggedTrack = { ...track, _source: 'user_queue' };
      if (!currentTrack || queue.length === 0) {
        playTrackFromList(taggedTrack, [taggedTrack], 'queue', 'User Queue');
        showToast(`Playing "${track.title}" now`);
        return;
      }

      // Remove existing duplicate if already upcoming in queue
      queue = queue.filter((t, idx) => idx <= queueIndex || t.id !== track.id);
      // Insert right after current song
      queue.splice(queueIndex + 1, 0, taggedTrack);
      if (isShuffle) initShuffledQueue();
      schedulePreloadNextTrack(800);
      renderDrawerQueue();
      showToast(`Playing next: "${track.title}"`);
    }

    function addTrackToQueue(track) {
      triggerHaptic('medium');
      const taggedTrack = { ...track, _source: 'user_queue' };
      if (!currentTrack || queue.length === 0) {
        playTrackFromList(taggedTrack, [taggedTrack], 'queue', 'User Queue');
        showToast(`Playing "${track.title}" now`);
        return;
      }

      queue.push(taggedTrack);
      if (isShuffle) initShuffledQueue();
      renderDrawerQueue();
      showToast(`Added to queue: "${track.title}"`);
    }

    function shareTrack(track) {
      triggerHaptic('light');
      if (!track) return;
      const shareData = {
        title: track.title,
        text: `Listen to "${track.title}" by ${track.artist} on Spoti`,
        url: window.location.origin
      };
      if (navigator.share) {
        navigator.share(shareData).catch(() => {});
      } else {
        try {
          navigator.clipboard.writeText(`${shareData.text} — ${shareData.url}`);
          showToast("Link copied to clipboard!");
        } catch (e) {
          showToast(`"${track.title}" by ${track.artist}`);
        }
      }
    }

    function removeFromQueue(realIdx, event) {
      if (event) event.stopPropagation();
      triggerHaptic('light');
      if (realIdx > queueIndex && realIdx < queue.length) {
        queue.splice(realIdx, 1);
        if (isShuffle) initShuffledQueue();
        schedulePreloadNextTrack(800);
        renderDrawerQueue();
        showToast("Removed from queue");
      }
    }

    function clearUpcomingQueue() {
      triggerHaptic('light');
      if (queueIndex >= 0 && queueIndex < queue.length) {
        queue = queue.slice(0, queueIndex + 1);
      } else {
        queue = [];
      }
      if (isShuffle) initShuffledQueue();
      renderDrawerQueue();
      showToast("Upcoming queue cleared");
    }

    function renderContextMenuBtnHtml(track) {
      if (track) registerTrack(track);
      const tid = track && track.id ? escapeHtml(track.id) : '';
      return `
        <button data-action="context-menu" data-track-id="${tid}" class="touch-target w-11 h-11 text-gray-400 hover:text-white rounded-xl hover:bg-white/10 active:scale-95 transition shrink-0" title="More options" aria-label="More options">
          <svg class="w-4 h-4 fill-current" viewBox="0 0 24 24"><path d="M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z"/></svg>
        </button>
      `;
    }

    // -------------------------------------------------------------
    // Karaoke / Synced Lyrics Engine (LRCLIB API)
    // -------------------------------------------------------------
    function toggleLyricsView() {
      triggerHaptic('light');
      isLyricsViewOpen = !isLyricsViewOpen;

      const thumbWrap = document.getElementById('drawer-thumb-wrap');
      const lyricsWrap = document.getElementById('drawer-lyrics-wrap');
      const toggleBtn = document.getElementById('toggle-lyrics-btn');

      if (isLyricsViewOpen) {
        if (thumbWrap) thumbWrap.classList.add('hidden');
        if (lyricsWrap) lyricsWrap.classList.remove('hidden');
        if (toggleBtn) toggleBtn.setAttribute('data-active', 'true');
        if (currentTrack) {
          loadLyricsForTrack(currentTrack);
        }
      } else {
        if (thumbWrap) thumbWrap.classList.remove('hidden');
        if (lyricsWrap) lyricsWrap.classList.add('hidden');
        if (toggleBtn) toggleBtn.setAttribute('data-active', 'false');
      }
    }

    async function loadLyricsForTrack(track) {
      if (!track || !track.id) return;
      if (activeLyricsTrackId === track.id && currentLyricsData) {
        renderLyricsDOM(currentLyricsData);
        return;
      }

      activeLyricsTrackId = track.id;
      currentActiveLyricIdx = -1;
      const scrollEl = document.getElementById('drawer-lyrics-scroll');
      if (scrollEl) {
        scrollEl.innerHTML = `
          <div class="py-16 flex flex-col items-center justify-center gap-2">
            <div class="w-5 h-5 border-2 border-emerald-400 border-t-transparent rounded-full animate-spin"></div>
            <span class="text-xs text-gray-400 font-medium">Fetching lyrics...</span>
          </div>
        `;
      }

      // Check IndexedDB lyrics cache first (lazy-migrating legacy localStorage entries)
      try {
        let cachedLyrics = (typeof SpotiDB.getLyrics === 'function') ? await SpotiDB.getLyrics(track.id) : null;
        if (!cachedLyrics) {
          const rawLegacy = localStorage.getItem('spoti_lyrics_' + track.id);
          if (rawLegacy) {
            cachedLyrics = JSON.parse(rawLegacy);
            if (typeof SpotiDB.saveLyrics === 'function') {
              SpotiDB.saveLyrics(track.id, cachedLyrics);
            }
            localStorage.removeItem('spoti_lyrics_' + track.id);
          }
        }
        if (cachedLyrics) {
          currentLyricsData = cachedLyrics;
          renderLyricsDOM(cachedLyrics);
          return;
        }
      } catch (e) {}

      // Clean track title and artist for higher search match rate
      const cleanTitle = (track.title || '')
        .replace(/\(.*?\)|\[.*?\]|feat\..*|ft\..*|official.*|music video|lyric video/gi, '')
        .trim();
      const cleanArtist = (track.artist || '')
        .replace(/feat\..*|ft\..*|,.*|&.*/gi, '')
        .trim();

      let lrclibData = null;

      try {
        // Attempt 1: Exact query via /api/get
        const getUrl = `https://lrclib.net/api/get?artist_name=${encodeURIComponent(cleanArtist)}&track_name=${encodeURIComponent(cleanTitle)}`;
        const res = await fetch(getUrl);
        if (res.ok) {
          lrclibData = await res.json();
        } else {
          // Attempt 2: Full search via /api/search
          const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(cleanArtist + ' ' + cleanTitle)}`;
          const searchRes = await fetch(searchUrl);
          if (searchRes.ok) {
            const list = await searchRes.json();
            if (Array.isArray(list) && list.length > 0) {
              lrclibData = list[0];
            }
          }
        }
      } catch (e) {
        console.warn('LRCLIB fetch error:', e);
      }

      if (!lrclibData || (!lrclibData.syncedLyrics && !lrclibData.plainLyrics)) {
        currentLyricsData = { synced: false, lines: [], empty: true };
        renderLyricsDOM(currentLyricsData);
        return;
      }

      // Parse synced lyrics or plain lyrics
      let result = null;
      if (lrclibData.syncedLyrics) {
        const rawLines = lrclibData.syncedLyrics.split('\n');
        const lines = [];
        const regex = /^\[(\d{2}):(\d{2})\.(\d{2,3})\]\s*(.*)$/;
        for (const line of rawLines) {
          const m = line.match(regex);
          if (m) {
            const min = parseInt(m[1], 10);
            const sec = parseInt(m[2], 10);
            const ms = parseInt(m[3].padEnd(3, '0').slice(0, 3), 10);
            const time = min * 60 + sec + ms / 1000;
            const text = m[4].trim();
            if (text) lines.push({ time, text });
          }
        }
        result = { synced: true, lines: lines };
      } else {
        const lines = lrclibData.plainLyrics
          .split('\n')
          .map(l => l.trim())
          .filter(l => l.length > 0);
        result = { synced: false, lines: lines };
      }

      currentLyricsData = result;
      try {
        if (typeof SpotiDB.saveLyrics === 'function') {
          await SpotiDB.saveLyrics(track.id, result);
        }
      } catch (e) {}

      if (activeLyricsTrackId === track.id) {
        renderLyricsDOM(result);
      }
    }

    function renderLyricsDOM(lyricsData) {
      const scrollEl = document.getElementById('drawer-lyrics-scroll');
      if (!scrollEl) return;

      if (!lyricsData || lyricsData.empty || !lyricsData.lines || lyricsData.lines.length === 0) {
        scrollEl.innerHTML = `
          <div class="py-16 text-center text-gray-400 text-xs flex flex-col items-center">
            <span class="w-10 h-10 rounded-full bg-white/5 text-gray-400 flex items-center justify-center mb-2">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 100-6 3 3 0 000 6z"/></svg>
            </span>
            <span>No synced lyrics found for this track.</span>
          </div>
        `;
        return;
      }

      scrollEl.innerHTML = '';
      if (lyricsData.synced) {
        lyricsData.lines.forEach((line, idx) => {
          const div = document.createElement('div');
          div.id = `lyric-line-${idx}`;
          div.className = "lyric-line lyric-line-inactive";
          div.innerText = line.text;
          div.onclick = () => seekToLyric(line.time);
          scrollEl.appendChild(div);
        });
        updateLyricsTimeSync(audio.currentTime);
      } else {
        // Plain unsynced lyrics
        lyricsData.lines.forEach(text => {
          const div = document.createElement('div');
          div.className = "py-1 text-sm font-medium text-gray-300";
          div.innerText = text;
          scrollEl.appendChild(div);
        });
      }
    }

    function seekToLyric(time) {
      triggerHaptic('light');
      audio.currentTime = time;
      if (audio.paused) {
        audio.play().catch(e => console.warn(e));
      }
    }

    function updateLyricsTimeSync(currentTime) {
      if (!isLyricsViewOpen || !currentLyricsData || !currentLyricsData.synced) return;
      const lines = currentLyricsData.lines;
      if (!lines || lines.length === 0) return;

      let activeIdx = -1;
      for (let i = 0; i < lines.length; i++) {
        if (currentTime >= lines[i].time - 0.25) {
          activeIdx = i;
        } else {
          break;
        }
      }

      if (activeIdx !== currentActiveLyricIdx) {
        if (currentActiveLyricIdx >= 0) {
          const prevEl = document.getElementById(`lyric-line-${currentActiveLyricIdx}`);
          if (prevEl) {
            prevEl.className = "lyric-line lyric-line-inactive";
          }
        }
        currentActiveLyricIdx = activeIdx;
        if (currentActiveLyricIdx >= 0) {
          const curEl = document.getElementById(`lyric-line-${currentActiveLyricIdx}`);
          if (curEl) {
            curEl.className = "lyric-line lyric-line-active";
            curEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Sleep Timer System (Milestone 3)
    // -------------------------------------------------------------
    function openSleepTimerModal() {
      triggerHaptic('light');
      updateSleepTimerModalUI();
      document.getElementById('sleep-timer-modal').classList.remove('hidden');
    }

    function closeSleepTimerModal() {
      document.getElementById('sleep-timer-modal').classList.add('hidden');
    }

    function updateSleepTimerModalUI() {
      ['0', '15', '30', '45', '60', 'track'].forEach(key => {
        const el = document.getElementById(`timer-check-${key}`);
        if (!el) return;
        if (String(sleepTimerMode) === key) {
          el.classList.remove('hidden');
        } else {
          el.classList.add('hidden');
        }
      });
    }

    function setSleepTimer(mode) {
      triggerHaptic('medium');
      clearInterval(sleepTimerInterval);
      audio.volume = 1.0;
      sleepTimerMode = mode;
      updateSleepTimerModalUI();
      closeSleepTimerModal();

      const timerLabel = document.getElementById('sleep-timer-label');
      const timerBtn = document.getElementById('sleep-timer-btn');

      if (mode === 0) {
        if (timerLabel) timerLabel.innerText = "Timer";
        if (timerBtn) timerBtn.setAttribute('data-active', 'false');
        showToast("Sleep timer turned off");
        return;
      }

      if (timerBtn) timerBtn.setAttribute('data-active', 'true');

      if (mode === 'track') {
        if (timerLabel) timerLabel.innerText = "End of Song";
        showToast("Sleep timer set for end of current song");
        return;
      }

      // Minutes timer
      sleepTimerRemainingSecs = mode * 60;
      updateTimerPillDisplay();
      showToast(`Sleep timer set for ${mode} minutes`);

      sleepTimerInterval = setInterval(() => {
        sleepTimerRemainingSecs--;
        updateTimerPillDisplay();

        // Smooth 15-second audio fade-out
        if (sleepTimerRemainingSecs <= 15 && sleepTimerRemainingSecs > 0) {
          audio.volume = Math.max(0, sleepTimerRemainingSecs / 15);
        }

        if (sleepTimerRemainingSecs <= 0) {
          clearInterval(sleepTimerInterval);
          audio.pause();
          audio.volume = 1.0;
          sleepTimerMode = 0;
          if (timerLabel) timerLabel.innerText = "Timer";
          if (timerBtn) timerBtn.setAttribute('data-active', 'false');
          showToast("Sleep timer ended. Goodnight!");
        }
      }, 1000);
    }

    function updateTimerPillDisplay() {
      const timerLabel = document.getElementById('sleep-timer-label');
      if (!timerLabel) return;
      const mm = Math.floor(sleepTimerRemainingSecs / 60);
      const ss = sleepTimerRemainingSecs % 60;
      timerLabel.innerText = `${mm}:${ss < 10 ? '0' : ''}${ss}`;
    }

    // -------------------------------------------------------------
    // Playback Speed Controller (Milestone 3)
    // -------------------------------------------------------------
    const SPEED_OPTIONS = [1.0, 1.2, 1.5, 0.8];
    function cyclePlaybackSpeed() {
      triggerHaptic('light');
      const idx = SPEED_OPTIONS.indexOf(playbackSpeed);
      const nextIdx = (idx + 1) % SPEED_OPTIONS.length;
      playbackSpeed = SPEED_OPTIONS[nextIdx];

      audio.playbackRate = playbackSpeed;
      updatePlaybackSpeedUI();
      try {
        localStorage.setItem('spoti_speed', String(playbackSpeed));
      } catch (e) {}
    }

    function updatePlaybackSpeedUI() {
      const label = document.getElementById('speed-label');
      const btn = document.getElementById('playback-speed-btn');
      if (label) label.innerText = `${playbackSpeed}x`;
      if (btn) btn.setAttribute('data-active', playbackSpeed !== 1.0 ? 'true' : 'false');
    }

    // -------------------------------------------------------------
    // Tactile Haptic Engine (Milestone 2)
    // -------------------------------------------------------------
    function triggerHaptic(type = 'light') {
      if (!('vibrate' in navigator)) return;
      try {
        if (type === 'light') navigator.vibrate(8);
        else if (type === 'medium') navigator.vibrate(18);
        else if (type === 'success') navigator.vibrate([10, 30, 15]);
      } catch (e) {}
    }

    // -------------------------------------------------------------
    // In-Memory Dominant Color & Ambient Aura Sampler (Milestone 1)
    // -------------------------------------------------------------
    function extractDominantColor(imgSrc, callback) {
      if (!imgSrc) return callback('rgb(255, 255, 255)', 'rgba(255, 255, 255, 0.08)');
      const img = new Image();
      img.crossOrigin = "Anonymous";
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          canvas.width = 16;
          canvas.height = 16;
          ctx.drawImage(img, 0, 0, 16, 16);
          const data = ctx.getImageData(0, 0, 16, 16).data;
          let r = 0, g = 0, b = 0, count = 0;
          for (let i = 0; i < data.length; i += 4) {
            const br = (data[i] + data[i+1] + data[i+2]) / 3;
            // Skip pure blacks or washed-out pure whites
            if (br > 28 && br < 232) {
              r += data[i]; g += data[i+1]; b += data[i+2]; count++;
            }
          }
          if (count > 0) {
            r = Math.round(r / count);
            g = Math.round(g / count);
            b = Math.round(b / count);
          } else {
            r = 42; g = 42; b = 48;
          }
          callback(`rgb(${r}, ${g}, ${b})`, `rgba(${r}, ${g}, ${b}, 0.22)`);
        } catch (e) {
          // Fallback if canvas is tainted by external cross-origin restrictions
          callback('rgb(255, 255, 255)', 'rgba(255, 255, 255, 0.08)');
        }
      };
      img.onerror = () => callback('rgb(255, 255, 255)', 'rgba(255, 255, 255, 0.08)');
      img.src = imgSrc;
    }

    // -------------------------------------------------------------
    // Animated 3-Bar Audio Equalizer Indicator (Milestone 1)
    // -------------------------------------------------------------
    function renderEqIndicatorHtml(trackId, trackTitle = '') {
      const isThis = currentTrack && (
        currentTrack.id === trackId ||
        currentTrack._origId === trackId ||
        (currentTrack.originalId && currentTrack.originalId === trackId) ||
        (currentTrack.title && trackTitle && currentTrack.title.toLowerCase() === trackTitle.toLowerCase())
      );
      const showClass = isThis ? 'inline-flex' : 'hidden';
      const pausedClass = !isPlaying ? 'spoti-eq-paused' : '';
      return `
        <span class="spoti-eq-indicator ${showClass} ${pausedClass} items-end gap-[2px] h-3 w-3 shrink-0" data-track-id="${escapeHtml(trackId)}" data-track-title="${escapeHtml(trackTitle)}">
          <span class="w-[2.5px] rounded-full spoti-eq-bar-1"></span>
          <span class="w-[2.5px] rounded-full spoti-eq-bar-2"></span>
          <span class="w-[2.5px] rounded-full spoti-eq-bar-3"></span>
        </span>
      `;
    }

    function updateTrackRowEqualizers() {
      document.querySelectorAll('.spoti-eq-indicator').forEach(el => {
        const trackId = el.getAttribute('data-track-id');
        const trackTitle = el.getAttribute('data-track-title');
        const isThis = currentTrack && (
          currentTrack.id === trackId ||
          currentTrack._origId === trackId ||
          (currentTrack.originalId && currentTrack.originalId === trackId) ||
          (currentTrack.title && trackTitle && currentTrack.title.toLowerCase() === trackTitle.toLowerCase())
        );
        if (isThis) {
          el.classList.remove('hidden');
          el.classList.add('inline-flex');
          el.classList.toggle('spoti-eq-paused', !isPlaying);
        } else {
          el.classList.add('hidden');
          el.classList.remove('inline-flex');
        }
      });
    }

    // -------------------------------------------------------------
    // Natural Fluid Gestures: Pull-to-Dismiss & Cover Swipe (Milestone 2)
    // -------------------------------------------------------------
    function initDrawerGestures() {
      const drawer = document.getElementById('now-playing-drawer');
      if (!drawer) return;

      let startY = 0;
      let currentY = 0;
      let isDraggingDrawer = false;
      let startTime = 0;

      drawer.addEventListener('touchstart', (e) => {
        if (drawer.scrollTop <= 0) {
          startY = e.touches[0].clientY;
          currentY = startY;
          startTime = Date.now();
          isDraggingDrawer = true;
        } else {
          isDraggingDrawer = false;
        }
      }, { passive: true });

      drawer.addEventListener('touchmove', (e) => {
        if (!isDraggingDrawer) return;
        currentY = e.touches[0].clientY;
        const deltaY = currentY - startY;

        if (deltaY > 0) {
          drawer.style.transition = 'none';
          drawer.style.transform = `translateY(${deltaY}px)`;
        } else {
          drawer.style.transform = '';
        }
      }, { passive: true });

      drawer.addEventListener('touchend', (e) => {
        if (!isDraggingDrawer) return;
        isDraggingDrawer = false;
        drawer.style.transition = 'transform 0.35s cubic-bezier(0.16, 1, 0.3, 1)';

        const deltaY = currentY - startY;
        const duration = Date.now() - startTime;
        const velocity = deltaY / Math.max(1, duration);

        if (deltaY > 120 || (velocity > 0.5 && deltaY > 35)) {
          triggerHaptic('light');
          closeNowPlayingDrawer();
        } else {
          drawer.style.transform = 'translateY(0)';
        }
      }, { passive: true });
    }

    function initCoverArtGestures() {
      const thumbWrap = document.getElementById('drawer-thumb-wrap');
      if (!thumbWrap) return;

      let startX = 0;
      let startY = 0;
      let currentX = 0;
      let currentY = 0;
      let isSwiping = false;

      thumbWrap.addEventListener('touchstart', (e) => {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        currentX = startX;
        currentY = startY;
        isSwiping = true;
        thumbWrap.style.transition = 'none';
      }, { passive: true });

      thumbWrap.addEventListener('touchmove', (e) => {
        if (!isSwiping) return;
        currentX = e.touches[0].clientX;
        currentY = e.touches[0].clientY;
        const deltaX = currentX - startX;
        const deltaY = currentY - startY;

        if (Math.abs(deltaX) > Math.abs(deltaY)) {
          const drag = deltaX * 0.45;
          const opacity = Math.max(0.35, 1 - Math.abs(deltaX) / 300);
          thumbWrap.style.transform = `translateX(${drag}px) scale(0.98)`;
          thumbWrap.style.opacity = `${opacity}`;
        }
      }, { passive: true });

      thumbWrap.addEventListener('touchend', (e) => {
        if (!isSwiping) return;
        isSwiping = false;
        thumbWrap.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.25s ease';

        const deltaX = currentX - startX;
        const deltaY = currentY - startY;

        if (Math.abs(deltaX) > Math.abs(deltaY)) {
          if (deltaX < -60) {
            // Swipe left -> Next track
            triggerHaptic('light');
            thumbWrap.style.transform = 'translateX(-80px)';
            thumbWrap.style.opacity = '0';
            setTimeout(() => {
              playNext();
              thumbWrap.style.transition = 'none';
              thumbWrap.style.transform = 'translateX(80px)';
              setTimeout(() => {
                thumbWrap.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.25s ease';
                thumbWrap.style.transform = 'translateX(0)';
                thumbWrap.style.opacity = '1';
              }, 30);
            }, 150);
            return;
          } else if (deltaX > 60) {
            // Swipe right -> Previous track
            triggerHaptic('light');
            thumbWrap.style.transform = 'translateX(80px)';
            thumbWrap.style.opacity = '0';
            setTimeout(() => {
              playPrev();
              thumbWrap.style.transition = 'none';
              thumbWrap.style.transform = 'translateX(-80px)';
              setTimeout(() => {
                thumbWrap.style.transition = 'transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.25s ease';
                thumbWrap.style.transform = 'translateX(0)';
                thumbWrap.style.opacity = '1';
              }, 30);
            }, 150);
            return;
          }
        }

        thumbWrap.style.transform = 'translateX(0) scale(1)';
        thumbWrap.style.opacity = '1';
      }, { passive: true });
    }

    // -------------------------------------------------------------
    // Client-Side Offline Storage Engine (IndexedDB)
    // Audio files are stored locally in the phone's browser storage
    // iPhone 7 acts purely as transient download proxy with 0 lingering bytes.
    // -------------------------------------------------------------

    // (SpotiDB is imported from ./db.js)


    async function refreshOfflineTrackIds() {
      try {
        const metadataList = await SpotiDB.getTracksMetadata();
        const idSet = new Set();
        metadataList.forEach(t => {
          if (t.id) idSet.add(t.id);
          if (t.original_id) idSet.add(t.original_id);
        });
        offlineTrackIdSet = idSet;
        const count = await SpotiDB.count();
        const countEl = document.getElementById('offline-songs-count');
        if (countEl) countEl.innerText = count;
        return idSet;
      } catch (e) {
        offlineTrackIdSet = new Set();
        return offlineTrackIdSet;
      }
    }

    async function convertImageUrlToBase64(url) {
      if (!url || typeof url !== 'string' || url.startsWith('data:')) return url;
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (!res.ok) return url;
        const blob = await res.blob();
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve(reader.result);
          reader.onerror = () => resolve(url);
          reader.readAsDataURL(blob);
        });
      } catch (e) {
        console.warn("Base64 image conversion error:", e);
        return url;
      }
    }

    async function migrateOfflineThumbnails() {
      if (!navigator.onLine) return;
      try {
        const db = await SpotiDB.open();
        const tx = db.transaction('tracks', 'readwrite');
        const store = tx.objectStore('tracks');
        const req = store.openCursor();
        req.onsuccess = async (e) => {
          const cursor = e.target.result;
          if (cursor) {
            const track = cursor.value;
            if (track && track.thumbnail && track.thumbnail.startsWith('http')) {
              try {
                const b64 = await convertImageUrlToBase64(track.thumbnail);
                if (b64 && b64.startsWith('data:')) {
                  track.thumbnail = b64;
                  cursor.update(track);
                }
              } catch (err) {}
            }
            cursor.continue();
          }
        };
      } catch (e) {
        console.warn("Thumbnail migration error:", e);
      }
    }

    function renderDownloadBtnHtml(track) {
      if (track) registerTrack(track);
      const tid = escapeHtml(track.id);
      const isDownloaded = offlineTrackIdSet.has(track.id) || (track.yt_id && offlineTrackIdSet.has(track.yt_id));
      if (isDownloaded) {
        return `
          <div data-dl-btn="${tid}" ${track.yt_id ? `data-dl-orig="${tid}" data-dl-btn="${escapeHtml(track.yt_id)}"` : ''} class="touch-target w-11 h-11 rounded-full bg-emerald-500/10 text-emerald-400 flex items-center justify-center shrink-0" title="Saved to device">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg>
          </div>
        `;
      }
      return `
        <button data-action="prompt-download" data-track-id="${tid}" data-dl-btn="${tid}" class="touch-target w-11 h-11 rounded-full bg-white/5 hover:bg-white/15 text-gray-300 hover:text-white flex items-center justify-center transition shrink-0 active:scale-95" title="Download / Add to Playlist">
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
        </button>
      `;
    }

    function updateDownloadProgressUI(trackId, percent, status, origId = null) {
      let selector = `[data-dl-btn="${trackId}"]`;
      if (origId && origId !== trackId) {
        selector += `, [data-dl-btn="${origId}"], [data-dl-orig="${origId}"]`;
      }
      const elements = document.querySelectorAll(selector);
      if (!elements || elements.length === 0) return;

      const pct = Math.max(0, Math.min(100, Math.round(percent || 0)));
      const circumference = 87.96;
      const offset = circumference - (circumference * pct / 100);

      elements.forEach(el => {
        const associatedOrigId = origId || el.getAttribute('data-dl-orig') || '';
        const origAttr = associatedOrigId ? `data-dl-orig="${associatedOrigId}"` : '';

        if (status === 'completed') {
          el.outerHTML = `
            <div data-dl-btn="${trackId}" ${origAttr} class="touch-target w-11 h-11 rounded-full bg-emerald-500/10 text-emerald-400 flex items-center justify-center shrink-0 transition duration-300 animate-pulse" title="Saved to device">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg>
            </div>
          `;
        } else if (status === 'error') {
          el.outerHTML = `
            <button data-action="prompt-download" data-track-id="${escapeHtml(trackId)}" data-dl-btn="${escapeHtml(trackId)}" ${origAttr} class="touch-target w-11 h-11 rounded-full bg-red-500/10 text-red-400 flex items-center justify-center shrink-0 active:scale-95" title="Download failed. Tap to retry.">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            </button>
          `;
        } else {
          el.outerHTML = `
            <div data-dl-btn="${trackId}" ${origAttr} class="relative touch-target w-11 h-11 flex items-center justify-center shrink-0" title="Downloading ${pct}%">
              <svg class="w-8 h-8 -rotate-90" viewBox="0 0 36 36">
                <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" stroke-width="3" class="text-white/10" />
                <circle cx="18" cy="18" r="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" class="text-emerald-400 transition-all duration-300" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}" />
              </svg>
              <span class="absolute text-[8px] font-bold text-emerald-300 font-mono tracking-tighter">${pct}%</span>
            </div>
          `;
        }
      });
    }

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .then(reg => {
          console.log('[Spoti SW] Active with scope:', reg.scope);
        })
        .catch(err => console.warn('[Spoti SW] Registration failed:', err));
    }

    let lastServerReachableStatus = false;
    let cachedServerInfo = null;
    async function isServerReachable(timeoutMs = 1500) {
      if (!navigator.onLine) {
        lastServerReachableStatus = false;
        return false;
      }
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch('/api/info', { signal: controller.signal, cache: 'no-store' });
        clearTimeout(tid);
        lastServerReachableStatus = res.ok;
        if (res.ok) {
          try { cachedServerInfo = await res.json(); } catch (e) {}
        }
        return res.ok;
      } catch (e) {
        lastServerReachableStatus = false;
        return false;
      }
    }

    async function authFetch(url, options = {}, timeoutMs = 4000) {
      options.headers = options.headers || {};
      const token = localStorage.getItem('spoti_token');
      if (token) {
        if (options.headers instanceof Headers) {
          options.headers.set('Authorization', `Bearer ${token}`);
        } else {
          options.headers['Authorization'] = `Bearer ${token}`;
        }
      }
      if (!options.cache) {
        options.cache = 'no-store';
      }
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), timeoutMs);
      if (options.signal) {
        options.signal.addEventListener('abort', () => controller.abort());
      }
      options.signal = controller.signal;
      try {
        const res = await fetch(url, options);
        clearTimeout(tid);
        return res;
      } catch (err) {
        clearTimeout(tid);
        throw err;
      }
    }

    function getUserPlaylistCacheKey() {
      if (!currentUser || !currentUser.id) {
        try {
          const cached = localStorage.getItem('spoti_user');
          if (cached) currentUser = JSON.parse(cached);
        } catch (e) {}
      }
      return currentUser && currentUser.id ? `spoti_user_pl_cache_${currentUser.id}` : 'spoti_user_pl_cache_guest';
    }

    function getLocalPlaylists() {
      const key = getUserPlaylistCacheKey();
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : [];
      } catch (e) {
        return [];
      }
    }

    function saveLocalPlaylists(playlists) {
      const key = getUserPlaylistCacheKey();
      try {
        localStorage.setItem(key, JSON.stringify(playlists || []));
      } catch (e) {
        console.warn("Failed to save local playlists:", e);
      }
    }

    function getPlaylistDetailCache(playlistId) {
      try {
        const raw = localStorage.getItem('spoti_pl_tracks_' + playlistId);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }

    function savePlaylistDetailCache(playlistId, tracks) {
      try {
        localStorage.setItem('spoti_pl_tracks_' + playlistId, JSON.stringify(tracks || []));
      } catch (e) {
        console.warn("Failed to cache playlist tracks:", e);
      }
    }

    function getPendingPlaylistOps() {
      try {
        const raw = localStorage.getItem('spoti_pending_pl_ops');
        return raw ? JSON.parse(raw) : [];
      } catch (e) {
        return [];
      }
    }

    function savePendingPlaylistOps(ops) {
      try {
        localStorage.setItem('spoti_pending_pl_ops', JSON.stringify(ops || []));
      } catch (e) {
        console.warn("Failed to save pending playlist ops:", e);
      }
    }

    function queuePlaylistOp(op) {
      const ops = getPendingPlaylistOps();
      ops.push({ ...op, queuedAt: Date.now() });
      savePendingPlaylistOps(ops);
    }

    let isSyncingOps = false;
    async function syncPendingPlaylistOps() {
      if (isSyncingOps || !navigator.onLine) return;
      const token = localStorage.getItem('spoti_token');
      if (!token) return;

      const ops = getPendingPlaylistOps();
      if (ops.length === 0) return;

      isSyncingOps = true;
      const remainingOps = [];
      const idMap = {};

      for (const op of ops) {
        try {
          if (op.op === 'create_playlist') {
            const res = await authFetch('/api/user-playlists', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: op.name, description: op.description || '' })
            });
            if (res.ok) {
              const serverPl = await res.json();
              idMap[op.localId] = serverPl.id;

              // Remap in local playlists cache
              let playlists = getLocalPlaylists();
              let idx = playlists.findIndex(p => p.id === op.localId);
              if (idx !== -1) {
                playlists[idx].id = serverPl.id;
                playlists[idx].is_local = false;
                saveLocalPlaylists(playlists);
              }

              // Remap in cached tracks detail
              const localTracks = getPlaylistDetailCache(op.localId);
              if (localTracks) {
                savePlaylistDetailCache(serverPl.id, localTracks);
                localStorage.removeItem('spoti_pl_tracks_' + op.localId);
              }

              if (activePlaylistId === op.localId) {
                activePlaylistId = serverPl.id;
              }
            } else {
              remainingOps.push(op);
            }
          } else if (op.op === 'add_track') {
            const targetPlId = idMap[op.playlistId] || op.playlistId;
            if (targetPlId.startsWith('pl_local_')) {
              remainingOps.push({ ...op, playlistId: targetPlId });
            } else {
              const res = await authFetch(`/api/user-playlists/${targetPlId}/tracks`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  id: op.track.id,
                  title: op.track.title,
                  artist: op.track.artist,
                  duration: op.track.duration || '',
                  thumbnail: op.track.thumbnail || '',
                  album: op.track.album || ''
                })
              });
              if (!res.ok) {
                remainingOps.push({ ...op, playlistId: targetPlId });
              }
            }
          } else if (op.op === 'remove_track') {
            const targetPlId = idMap[op.playlistId] || op.playlistId;
            if (!targetPlId.startsWith('pl_local_')) {
              const res = await authFetch(`/api/user-playlists/${targetPlId}/tracks/${op.trackId}`, {
                method: 'DELETE'
              });
              if (!res.ok && res.status !== 404) {
                remainingOps.push({ ...op, playlistId: targetPlId });
              }
            }
          } else if (op.op === 'delete_playlist') {
            const targetPlId = idMap[op.playlistId] || op.playlistId;
            if (!targetPlId.startsWith('pl_local_')) {
              const res = await authFetch(`/api/user-playlists/${targetPlId}`, {
                method: 'DELETE'
              });
              if (!res.ok && res.status !== 404) {
                remainingOps.push({ ...op, playlistId: targetPlId });
              }
            }
          }
        } catch (err) {
          console.warn("[Sync] Error syncing op:", op, err);
          if (op.playlistId && idMap[op.playlistId]) {
            op.playlistId = idMap[op.playlistId];
          }
          remainingOps.push(op);
          break;
        }
      }

      savePendingPlaylistOps(remainingOps);
      isSyncingOps = false;

      if (remainingOps.length < ops.length) {
        loadUserPlaylists();
      }
    }

    // -------------------------------------------------------------
    // Central Library Sync Engine (PocketBase user_library)
    // -------------------------------------------------------------
    const PENDING_LIB_OPS_KEY = 'spoti_pending_lib_ops';

    function getPendingLibraryOps() {
      try {
        return JSON.parse(localStorage.getItem(PENDING_LIB_OPS_KEY) || '[]');
      } catch (e) {
        return [];
      }
    }

    function savePendingLibraryOps(ops) {
      try {
        localStorage.setItem(PENDING_LIB_OPS_KEY, JSON.stringify(ops));
      } catch (e) {}
    }

    function queueLibraryOp(op) {
      const ops = getPendingLibraryOps();
      ops.push(op);
      savePendingLibraryOps(ops);
    }

    async function syncSingleTrackToLibrary(track) {
      if (!track || !track.id) return;
      const safeThumb = (track.thumbnail && !track.thumbnail.startsWith('data:') && track.thumbnail.length < 4000) ? track.thumbnail : '';
      const token = localStorage.getItem('spoti_token');
      if (navigator.onLine && token) {
        try {
          const res = await authFetch('/api/library/tracks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: track.id,
              title: track.title || 'Unknown Title',
              artist: track.artist || '',
              duration: track.duration || '--:--',
              thumbnail: safeThumb,
              album: track.album || '',
              source: track.source || 'download'
            })
          });
          if (!res.ok && res.status !== 400 && res.status !== 409) {
            queueLibraryOp({ op: 'add_library_track', track: { ...track, thumbnail: safeThumb } });
          }
        } catch (e) {
          queueLibraryOp({ op: 'add_library_track', track: { ...track, thumbnail: safeThumb } });
        }
      } else {
        queueLibraryOp({ op: 'add_library_track', track: { ...track, thumbnail: safeThumb } });
      }
    }

    async function syncPendingLibraryOps() {
      if (!navigator.onLine || !localStorage.getItem('spoti_token')) return;
      const ops = getPendingLibraryOps();
      if (!ops || ops.length === 0) return;

      const remainingOps = [];
      for (const op of ops) {
        try {
          if (op.op === 'add_library_track' && op.track) {
            const safeThumb = (op.track.thumbnail && !op.track.thumbnail.startsWith('data:') && op.track.thumbnail.length < 4000) ? op.track.thumbnail : '';
            const res = await authFetch('/api/library/tracks', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: op.track.id,
                title: op.track.title || 'Unknown Title',
                artist: op.track.artist || '',
                duration: op.track.duration || '--:--',
                thumbnail: safeThumb,
                album: op.track.album || '',
                source: op.track.source || 'download'
              })
            });
            if (!res.ok && res.status !== 400 && res.status !== 409) {
              remainingOps.push(op);
            }
          }
        } catch (e) {
          remainingOps.push(op);
        }
      }
      savePendingLibraryOps(remainingOps);
    }

    async function initAuth() {
      // Purge any historically malformed ops containing base64 data URIs
      try {
        const rawOps = localStorage.getItem(PENDING_LIB_OPS_KEY);
        if (rawOps) {
          const ops = JSON.parse(rawOps);
          const sanitized = ops.map(op => {
            if (op.track && op.track.thumbnail && op.track.thumbnail.startsWith('data:')) {
              op.track.thumbnail = '';
            }
            return op;
          });
          localStorage.setItem(PENDING_LIB_OPS_KEY, JSON.stringify(sanitized));
        }
        // Purge any stale legacy key
        localStorage.removeItem('spoti_pending_library_ops');
      } catch (e) {}

      const token = localStorage.getItem('spoti_token');
      const nameDisplay = document.getElementById('user-name-display');
      const dropdownUser = document.getElementById('dropdown-username');
      const avatarIcon = document.getElementById('user-avatar-icon');

      const guestSvg = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/></svg>`;
      const getUserInitialBadge = (u) => `<span class="text-[10px] font-bold uppercase text-emerald-400 leading-none">${(u || 'U').charAt(0)}</span>`;

      if (!token) {
        currentUser = null;
        userLikedTrackIds.clear();
        if (nameDisplay) nameDisplay.innerText = "Login";
        if (dropdownUser) dropdownUser.innerText = "Guest (Not logged in)";
        if (avatarIcon) avatarIcon.innerHTML = guestSvg;
        updateNowPlayingLikeState();
        return false;
      }

      try {
        const res = await authFetch('/api/auth/me');
        const data = await res.json();
        if (data.authenticated && data.user) {
          currentUser = data.user;
          localStorage.setItem('spoti_user', JSON.stringify(currentUser));
          if (nameDisplay) nameDisplay.innerText = currentUser.username;
          if (dropdownUser) dropdownUser.innerText = currentUser.username;
          if (avatarIcon) avatarIcon.innerHTML = getUserInitialBadge(currentUser.username);
          await syncUserFavorites();
          return true;
        } else {
          localStorage.removeItem('spoti_token');
          localStorage.removeItem('spoti_user');
          currentUser = null;
          userLikedTrackIds.clear();
          if (nameDisplay) nameDisplay.innerText = "Login";
          if (dropdownUser) dropdownUser.innerText = "Guest (Not logged in)";
          if (avatarIcon) avatarIcon.innerHTML = guestSvg;
          updateNowPlayingLikeState();
          return false;
        }
      } catch (e) {
        console.error("Auth check failed:", e);
        const cachedUser = localStorage.getItem('spoti_user');
        if (cachedUser) {
          try {
            currentUser = JSON.parse(cachedUser);
            if (nameDisplay) nameDisplay.innerText = currentUser.username;
            if (dropdownUser) dropdownUser.innerText = currentUser.username;
            if (avatarIcon) avatarIcon.innerHTML = getUserInitialBadge(currentUser.username);
            return true;
          } catch(err) {}
        }
        return false;
      }
    }

    async function syncUserFavorites() {
      if (!currentUser) {
        userLikedTrackIds.clear();
        updateNowPlayingLikeState();
        return;
      }
      try {
        const res = await authFetch('/api/favorites');
        if (res.ok) {
          const data = await res.json();
          userLikedTrackIds = new Set((data.tracks || []).map(t => t.id));
          updateNowPlayingLikeState();
        }
      } catch (e) {
        console.error("Sync favorites error:", e);
      }
    }

    function toggleUserDropdown() {
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      const menu = document.getElementById('user-dropdown-menu');
      if (menu) menu.classList.toggle('hidden');
    }

    document.addEventListener('click', (e) => {
      const profileDiv = document.getElementById('user-profile-btn')?.parentElement;
      const menu = document.getElementById('user-dropdown-menu');
      if (profileDiv && menu && !profileDiv.contains(e.target)) {
        menu.classList.add('hidden');
      }
    });

    let isAuthStartup = false;

    function openAuthModal(mode = 'login', startup = false) {
      isAuthStartup = startup;
      const menu = document.getElementById('user-dropdown-menu');
      if (menu) menu.classList.add('hidden');

      const titleEl = document.getElementById('auth-modal-title');
      const descEl = document.getElementById('auth-modal-desc');
      const submitBtn = document.getElementById('auth-submit-btn');
      if (titleEl) titleEl.innerText = "Sign in to Spoti";
      if (descEl) descEl.innerText = "Access your playlists and favorites";
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerText = "Log In";
      }

      document.getElementById('auth-username').value = '';
      document.getElementById('auth-password').value = '';
      const errEl = document.getElementById('auth-error-msg');
      if (errEl) {
        errEl.classList.add('hidden');
        errEl.innerText = '';
      }

      const closeBtn = document.getElementById('auth-close-btn');
      if (closeBtn) {
        const canDismiss = Boolean(currentUser) || !navigator.onLine || !lastServerReachableStatus;
        closeBtn.classList.toggle('hidden', !canDismiss);
      }

      document.getElementById('auth-modal').classList.remove('hidden');
      // Do NOT auto-focus on startup or when offline - prevents iOS WebKit keyboard slide-up & auto-zoom
      if (!startup && !isAuthStartup && navigator.onLine) {
        setTimeout(() => {
          try { document.getElementById('auth-username').focus(); } catch(e) {}
        }, 100);
      }
    }

    function handleAuthBackdrop(event) {
      if (!currentUser && navigator.onLine && lastServerReachableStatus) {
        return;
      }
      closeAuthModal();
    }

    function closeAuthModal() {
      document.getElementById('auth-modal').classList.add('hidden');
      isAuthStartup = false;
      resetViewportScroll();
      if (!currentUser && (!navigator.onLine || !lastServerReachableStatus)) {
        enterOfflineMode();
      }
    }

    function openChangePasswordModal() {
      const menu = document.getElementById('user-dropdown-menu');
      if (menu) menu.classList.add('hidden');
      const cur = document.getElementById('cp-current-password');
      const nxt = document.getElementById('cp-new-password');
      const err = document.getElementById('cp-error-msg');
      if (cur) cur.value = '';
      if (nxt) nxt.value = '';
      if (err) { err.classList.add('hidden'); err.innerText = ''; }
      const modal = document.getElementById('change-password-modal');
      if (modal) modal.classList.remove('hidden');
    }

    function closeChangePasswordModal() {
      const modal = document.getElementById('change-password-modal');
      if (modal) modal.classList.add('hidden');
      resetViewportScroll();
    }

    async function submitChangePassword() {
      const cur = document.getElementById('cp-current-password')?.value || '';
      const nxt = document.getElementById('cp-new-password')?.value || '';
      const err = document.getElementById('cp-error-msg');
      const btn = document.getElementById('cp-submit-btn');
      if (!cur || !nxt) {
        if (err) { err.innerText = 'Please fill in both password fields.'; err.classList.remove('hidden'); }
        return;
      }
      if (nxt.length < 8) {
        if (err) { err.innerText = 'New password must be at least 8 characters.'; err.classList.remove('hidden'); }
        return;
      }
      if (btn) { btn.disabled = true; btn.innerText = 'Updating...'; }
      try {
        const res = await authFetch('/api/auth/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ current_password: cur, new_password: nxt })
        }, 10000);
        const data = await res.json();
        if (!res.ok) {
          if (err) { err.innerText = data.detail || 'Could not update password.'; err.classList.remove('hidden'); }
          return;
        }
        if (data.token) localStorage.setItem('spoti_token', data.token);
        closeChangePasswordModal();
        showToast('Password updated successfully');
      } catch (e) {
        if (err) { err.innerText = 'Connection error while updating password.'; err.classList.remove('hidden'); }
      } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Update Password'; }
      }
    }

    async function openStorageModal() {
      const menu = document.getElementById('user-dropdown-menu');
      if (menu) menu.classList.add('hidden');
      const modal = document.getElementById('storage-modal');
      const body = document.getElementById('storage-stats-body');
      if (modal) modal.classList.remove('hidden');
      if (!body) return;
      body.textContent = 'Calculating storage usage...';
      try {
        const stats = (typeof SpotiDB.getStorageStats === 'function')
          ? await SpotiDB.getStorageStats()
          : { trackCount: offlineTrackIdSet.size, tracksBytes: 0, usageBytes: 0, quotaBytes: 0 };
        const toMb = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
        body.innerHTML = '';
        const rows = [
          ['Offline Tracks', `${stats.trackCount} songs (${toMb(stats.tracksBytes)})`],
          ['Total App Storage', toMb(stats.usageBytes)],
          ['Device Quota', stats.quotaBytes > 0 ? toMb(stats.quotaBytes) : 'Unavailable']
        ];
        rows.forEach(([label, value]) => {
          const line = document.createElement('div');
          line.className = 'flex items-center justify-between';
          const l = document.createElement('span');
          l.className = 'text-zinc-400';
          l.textContent = label;
          const v = document.createElement('span');
          v.className = 'text-white font-mono-time';
          v.textContent = value;
          line.appendChild(l);
          line.appendChild(v);
          body.appendChild(line);
        });
      } catch (e) {
        body.textContent = 'Could not read storage usage.';
      }
    }

    function closeStorageModal() {
      const modal = document.getElementById('storage-modal');
      if (modal) modal.classList.add('hidden');
      resetViewportScroll();
    }

    async function clearCoverCache() {
      try {
        if ('caches' in window) {
          await caches.delete('spoti-runtime-v1');
        }
        showToast('Cover & runtime cache cleared');
        openStorageModal();
      } catch (e) {
        showToast('Could not clear cache');
      }
    }

    async function removeNonPlaylistDownloads() {
      try {
        const allOffline = await SpotiDB.getTracksMetadata();
        if (!allOffline.length) {
          showToast('No offline downloads to remove');
          return;
        }
        const protectedIds = new Set();
        for (const pl of (userPlaylistsCache || [])) {
          if (pl && !pl.is_offline_playlist && !pl.is_system) {
            const cached = getPlaylistDetailCache(pl.id) || [];
            cached.forEach(t => { if (t && t.id) protectedIds.add(t.id); });
          }
        }
        const toRemove = allOffline.filter(t => t && t.id && !protectedIds.has(t.id));
        if (!toRemove.length) {
          showToast('All offline songs belong to playlists');
          return;
        }
        const freedBytes = toRemove.reduce((s, t) => s + (t.sizeBytes || 0), 0);
        const freedMb = (freedBytes / (1024 * 1024)).toFixed(1);
        if (!confirm(`Remove ${toRemove.length} downloaded song(s) (${freedMb} MB) not in any custom playlist from this device?`)) {
          return;
        }
        for (const t of toRemove) {
          await SpotiDB.deleteTrack(t.id);
        }
        await refreshOfflineTrackIds();
        loadLibrary();
        showToast(`Removed ${toRemove.length} songs (${freedMb} MB freed)`);
        openStorageModal();
      } catch (e) {
        showToast('Failed to clean downloads');
      }
    }

    async function submitAuth() {
      const username = document.getElementById('auth-username').value.trim();
      const password = document.getElementById('auth-password').value;
      const errEl = document.getElementById('auth-error-msg');
      const submitBtn = document.getElementById('auth-submit-btn');

      if (!username || username.length < 2) {
        errEl.innerText = "Username must be at least 2 characters.";
        errEl.classList.remove('hidden');
        return;
      }
      if (!password) {
        errEl.innerText = "Please enter your password.";
        errEl.classList.remove('hidden');
        return;
      }

      submitBtn.disabled = true;
      submitBtn.innerText = "Connecting...";

      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
        const data = await res.json();

        if (!res.ok) {
          errEl.innerText = data.detail || "Authentication failed.";
          errEl.classList.remove('hidden');
          submitBtn.disabled = false;
          submitBtn.innerText = 'Log In';
          return;
        }

        userPlaylistsCache = [];
        userLikedTrackIds.clear();
        currentUser = { id: data.id, username: data.username };
        localStorage.setItem('spoti_token', data.token);
        localStorage.setItem('spoti_user', JSON.stringify(currentUser));

        // Migrate any local guest playlists created offline to user's account cache
        try {
          const rawGuest = localStorage.getItem('spoti_user_pl_cache_guest');
          if (rawGuest) {
            const guestPls = JSON.parse(rawGuest) || [];
            const localGuestPls = guestPls.filter(p => p.id && p.id.startsWith('pl_local_'));
            if (localGuestPls.length > 0) {
              const userKey = `spoti_user_pl_cache_${data.id}`;
              let userPls = [];
              const rawUser = localStorage.getItem(userKey);
              if (rawUser) userPls = JSON.parse(rawUser) || [];
              for (const gp of localGuestPls) {
                if (!userPls.some(p => p.id === gp.id)) {
                  userPls.push(gp);
                }
                // Queue playlist creation in PocketBase
                queuePlaylistOp({
                  op: 'create_playlist',
                  localId: gp.id,
                  name: gp.title,
                  description: gp.description || ''
                });
                // Queue all cached tracks for this playlist
                const cachedTracks = getPlaylistDetailCache(gp.id) || [];
                for (const tr of cachedTracks) {
                  queuePlaylistOp({
                    op: 'add_track',
                    playlistId: gp.id,
                    track: tr
                  });
                }
              }
              localStorage.setItem(userKey, JSON.stringify(userPls));
              localStorage.removeItem('spoti_user_pl_cache_guest');
              await syncPendingPlaylistOps();
            }
          }
        } catch (mErr) {
          console.warn("Guest playlist migration error:", mErr);
        }

        // Migrate any local offline tracks in SpotiDB to user's central PocketBase library (chronological order)
        try {
          const localTracks = await SpotiDB.getTracksMetadata();
          await syncLibraryTracksChronologically(localTracks);
        } catch (libErr) {
          console.warn("Library migration on login error:", libErr);
        }

        closeAuthModal();
        await initAuth();
        await loadUserPlaylists(true);
        loadTrending();
        showToast(`Welcome, ${data.username}!`);
      } catch (e) {
        console.error("Authentication submission error:", e);
        errEl.innerText = (e && e.message) ? `Connection error (${e.message}). Make sure server is reachable.` : "Connection error. Make sure server is reachable.";
        errEl.classList.remove('hidden');
      } finally {
        submitBtn.disabled = false;
        submitBtn.innerText = 'Log In';
      }
    }

    function handleLogout() {
      if (currentUser && currentUser.id) {
        localStorage.removeItem(`spoti_user_pl_cache_${currentUser.id}`);
      }
      localStorage.removeItem('spoti_user_playlists_cache');
      localStorage.removeItem('spoti_token');
      localStorage.removeItem('spoti_user');
      currentUser = null;
      userLikedTrackIds.clear();
      userPlaylistsCache = [];
      activePlaylistId = null;
      activePlaylistIsUser = false;
      const menu = document.getElementById('user-dropdown-menu');
      if (menu) menu.classList.add('hidden');
      initAuth();
      loadUserPlaylists();
      updateNowPlayingLikeState();
      showToast("Logged out successfully");
      openAuthModal('login', true);
    }

    async function toggleLikeCurrentTrack() {
      if (!currentTrack) return;
      await toggleLikeTrack(currentTrack);
    }

    async function toggleLikeTrack(track, event) {
      if (event) event.stopPropagation();
      triggerHaptic('success');
      if (!currentUser) {
        showToast("Please log in to like songs");
        openAuthModal('login');
        return;
      }

      const isLiked = userLikedTrackIds.has(track.id);
      if (isLiked) {
        try {
          const res = await authFetch(`/api/favorites/${track.id}`, { method: 'DELETE' });
          if (res.ok) {
            userLikedTrackIds.delete(track.id);
            showToast("Removed from Liked Songs");
            updateNowPlayingLikeState();
            if (activePlaylistId === 'user_pl_liked_songs') {
              openPlaylist('user_pl_liked_songs', true);
            }
            if (typeof loadUserPlaylists === 'function') loadUserPlaylists();
          }
        } catch (e) {
          showToast("Failed to remove like");
        }
      } else {
        try {
          const res = await authFetch('/api/favorites', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: track.id,
              title: track.title,
              artist: track.artist || '',
              duration: track.duration || '',
              thumbnail: track.thumbnail || '',
              album: track.album || ''
            })
          });
          if (res.ok) {
            userLikedTrackIds.add(track.id);
            showToast("Added to Liked Songs");
            updateNowPlayingLikeState();
            if (activePlaylistId === 'user_pl_liked_songs') {
              openPlaylist('user_pl_liked_songs', true);
            }
            if (typeof loadUserPlaylists === 'function') loadUserPlaylists();
          }
        } catch (e) {
          showToast("Failed to like song");
        }
      }
    }

    function updateNowPlayingLikeState() {
      const isLiked = currentTrack && userLikedTrackIds.has(currentTrack.id);
      const miniIcon = document.getElementById('mini-like-icon');
      const miniBtn = document.getElementById('mini-like-btn');
      const drawerIcon = document.getElementById('drawer-like-icon');
      const drawerBtn = document.getElementById('drawer-like-btn');

      if (miniIcon && miniBtn) {
        if (isLiked) {
          miniIcon.setAttribute('fill', 'currentColor');
          miniBtn.className = "p-2 text-red-500 hover:text-red-400";
        } else {
          miniIcon.setAttribute('fill', 'none');
          miniBtn.className = "p-2 text-gray-400 hover:text-red-400";
        }
      }

      if (drawerIcon && drawerBtn) {
        if (isLiked) {
          drawerIcon.setAttribute('fill', 'currentColor');
          drawerBtn.classList.add('text-rose-500');
          drawerBtn.classList.remove('text-zinc-400');
        } else {
          drawerIcon.setAttribute('fill', 'none');
          drawerBtn.classList.remove('text-rose-500');
          drawerBtn.classList.add('text-zinc-400');
        }
      }
    }

    window.addEventListener('DOMContentLoaded', async () => {
      window.scrollTo(0, 0);

      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }

      // 1. Wire audio controls, gestures, and UI events early so the app is 100% interactive
      setupAudioEvents();
      setupMediaSession();
      initDrawerGestures();
      initCoverArtGestures();
      updatePlaybackSpeedUI();

      // 2. Refresh and index local offline tracks from device storage
      await refreshOfflineTrackIds();

      // 3. Fast probe for actual server reachability (1.5s timeout)
      const serverUp = await isServerReachable(1500);

      if (!serverUp) {
        // Device is offline OR local server is unreachable
        enterOfflineMode();
      } else {
        // Server is verified online and reachable
        const loggedIn = await initAuth();
        migrateOfflineThumbnails();
        if (!loggedIn && navigator.onLine) {
          openAuthModal('login', true);
        }
        loadServerInfo();
        if (loggedIn) {
          loadTrending();
          loadUserPlaylists(true);
        }
      }
    });

    function enterOfflineMode() {
      closeAuthModal();
      const badge = document.getElementById('offline-badge');
      if (badge) badge.classList.remove('hidden');

      if (!currentUser) {
        try {
          const cached = localStorage.getItem('spoti_user');
          if (cached) currentUser = JSON.parse(cached);
        } catch(e) {}
      }

      switchTab('library');
      switchLibrarySubtab('playlists', true);
      showToast('Offline Mode: Playing songs downloaded to your phone');
    }

    function exitOfflineMode() {
      const badge = document.getElementById('offline-badge');
      if (badge) badge.classList.add('hidden');
      showToast('Reconnected to server');
      lastServerReachableStatus = true;
      initAuth();
      loadTrending();
      loadUserPlaylists();
    }

    window.addEventListener('offline', () => {
      enterOfflineMode();
    });

    window.addEventListener('online', () => {
      exitOfflineMode();
      syncPendingPlaylistOps();
      syncPendingLibraryOps();
      refreshOfflineTrackIds();
    });

    // Prevent document-level scroll drift in iOS PWA standalone mode
    window.addEventListener('scroll', () => {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
    }, { passive: true });

    async function loadServerInfo() {
      const displayEl = document.getElementById('server-url-display');
      if (cachedServerInfo && cachedServerInfo.url) {
        if (displayEl) displayEl.innerText = cachedServerInfo.url;
        return;
      }
      try {
        const res = await fetch('/api/info');
        const data = await res.json();
        cachedServerInfo = data;
        if (displayEl) displayEl.innerText = data.url;
      } catch (e) {
        console.error('Info error:', e);
      }
    }

    function switchTab(tab) {
      if (tab === 'home' && (!navigator.onLine || !lastServerReachableStatus)) {
        showToast('Explore is unavailable offline. Showing your offline library.');
        switchTab('library');
        switchLibrarySubtab('playlists', true);
        return;
      }

      const mainContent = document.getElementById('main-content');
      if (mainContent && activeTab) {
        tabScrollPositions[activeTab] = mainContent.scrollTop;
      }

      activeTab = tab;
      resetViewportScroll();
      if (tab !== 'playlist') {
        activePlaylistId = null;
      }

      ['home', 'search', 'library', 'playlist'].forEach(t => {
        const el = document.getElementById(`tab-${t}`);
        if (el) el.classList.add('hidden');
        const navBtn = document.getElementById(`nav-${t}`);
        if (navBtn) navBtn.setAttribute('data-active', 'false');
      });

      const activeEl = document.getElementById(`tab-${tab}`);
      if (activeEl) activeEl.classList.remove('hidden');

      const activeNav = document.getElementById(`nav-${tab}`);
      if (activeNav) activeNav.setAttribute('data-active', 'true');

      if (tab === 'library') {
        if (librarySubtab === 'playlists') loadUserPlaylists();
        else loadLibrary();
      }

      if (mainContent) {
        const savedPos = tabScrollPositions[tab] || 0;
        requestAnimationFrame(() => {
          mainContent.scrollTop = savedPos;
        });
      }
    }

    // -------------------------------------------------------------
    // Library Subtabs & Custom Playlists
    // -------------------------------------------------------------
    function switchLibrarySubtab(subtab, force = false) {
      if (!force && librarySubtab === subtab) return;
      librarySubtab = subtab;
      const plBtn = document.getElementById('lib-subtab-playlists');
      const offBtn = document.getElementById('lib-subtab-offline');
      const plView = document.getElementById('library-playlists-view');
      const offView = document.getElementById('library-offline-view');

      if (subtab === 'playlists') {
        if (plBtn) plBtn.setAttribute('data-active', 'true');
        if (offBtn) offBtn.setAttribute('data-active', 'false');
        if (plView) plView.classList.remove('hidden');
        if (offView) offView.classList.add('hidden');
        loadUserPlaylists();
      } else {
        if (offBtn) offBtn.setAttribute('data-active', 'true');
        if (plBtn) plBtn.setAttribute('data-active', 'false');
        if (offView) offView.classList.remove('hidden');
        if (plView) plView.classList.add('hidden');
        loadLibrary();
      }
    }

    let playlistRenderSeq = 0;
    async function renderUserPlaylistsDOM(playlists) {
      const container = document.getElementById('user-playlists-grid');
      if (!container) return;

      const currentSeq = ++playlistRenderSeq;

      let list = Array.isArray(playlists) ? playlists.filter(p => p && typeof p === 'object') : [];

      // Deduplicate by playlist ID to prevent ghost duplicate cards
      const seenPlIds = new Set();
      list = list.filter(p => {
        if (!p || !p.id) return false;
        if (seenPlIds.has(p.id)) return false;
        seenPlIds.add(p.id);
        return true;
      });

      // Always ensure Downloaded Songs virtual playlist exists, even offline
      if (!list.some(p => p && p.id === 'user_pl_offline_downloads')) {
        list.unshift({
          id: 'user_pl_offline_downloads',
          title: 'Downloaded Songs',
          description: 'Songs saved on this device (offline)',
          is_offline_playlist: true,
          is_system: true,
          track_count: 0
        });
      }

      userPlaylistsCache = list;

      // Custom playlists are user-created non-system playlists
      const customPlaylists = list.filter(p => p && p.is_user_playlist && !p.is_system);
      const plCountEl = document.getElementById('user-pl-count');
      if (plCountEl) plCountEl.innerText = customPlaylists.length;

      const currentOfflineCount = (typeof offlineTrackIdSet !== 'undefined' && offlineTrackIdSet instanceof Set)
        ? offlineTrackIdSet.size
        : 0;
      const offlineBadgeEl = document.getElementById('offline-songs-count');
      if (offlineBadgeEl) offlineBadgeEl.innerText = currentOfflineCount;

      const fragment = document.createDocumentFragment();

      list.forEach(pl => {
        try {
          let badgeText = `${pl.track_count || 0} ${pl.track_count === 1 ? 'song' : 'songs'}`;
          let descText = pl.description || 'Custom Playlist';
          let thumbMarkup = '';

          if (pl.is_offline_playlist) {
            const totalSyncedCount = pl.track_count || 0;
            if (totalSyncedCount > 0 && totalSyncedCount !== currentOfflineCount) {
              badgeText = `${totalSyncedCount} synced • ${currentOfflineCount} on device`;
              descText = `${totalSyncedCount} songs in library (${currentOfflineCount} saved on this device)`;
            } else {
              badgeText = `${currentOfflineCount} on device`;
              descText = `${currentOfflineCount} songs saved on this device (offline)`;
            }
            const firstThumb = (pl.tracks && pl.tracks.length > 0 && pl.tracks[0].thumbnail) 
              ? pl.tracks[0].thumbnail 
              : (pl.thumbnail && !pl.thumbnail.includes('unsplash') ? pl.thumbnail : '');
            thumbMarkup = `
              <img id="user-pl-offline-thumb-img" src="${firstThumb}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" style="${firstThumb ? '' : 'display:none;'}" alt="pl">
              <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-300" style="${firstThumb ? 'display:none;' : ''}">
                <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
              </div>
            `;
          } else if (pl.is_liked_playlist) {
            badgeText = `${pl.track_count || 0} favorites`;
            thumbMarkup = `
              ${pl.thumbnail ? `<img src="${pl.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="pl">` : ''}
              <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-rose-400" style="${pl.thumbnail ? 'display:none;' : ''}">
                <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
              </div>
            `;
          } else {
            // Custom user playlist
            thumbMarkup = `
              ${pl.thumbnail ? `<img src="${pl.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="pl">` : ''}
              <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${pl.thumbnail ? 'display:none;' : ''}">
                <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
              </div>
            `;
          }

          const card = document.createElement('div');
          card.className = "spoti-row group";
          card.onclick = () => openPlaylist(pl.id, true);
          const badgeElId = pl.is_offline_playlist ? 'id="user-pl-offline-badge-text"' : '';
          card.innerHTML = `
            <div class="relative w-12 h-12 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
              ${thumbMarkup}
            </div>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-white line-clamp-1">${escapeHtml(pl.title || 'Untitled Playlist')}</div>
              <div ${badgeElId} class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(badgeText)}</div>
            </div>
            <div class="w-8 h-8 rounded-full flex items-center justify-center text-zinc-500 group-hover:text-white transition shrink-0">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>
            </div>
          `;
          fragment.appendChild(card);
        } catch (cardErr) {
          console.warn("Failed to render individual playlist card:", pl, cardErr);
        }
      });

      // If no custom playlists exist, display helpful empty state
      if (customPlaylists.length === 0) {
        const emptyCard = document.createElement('div');
        emptyCard.className = "col-span-full py-8 text-center text-zinc-500 text-xs";
        emptyCard.innerHTML = `
          No custom playlists yet.<br>
          <button onclick="openCreatePlaylistModal()" class="mt-3 touch-target h-11 px-4 text-xs spoti-pill font-medium">
            + Create Playlist
          </button>
        `;
        fragment.appendChild(emptyCard);
      }

      if (typeof container.replaceChildren === 'function') {
        container.replaceChildren(fragment);
      } else {
        container.innerHTML = '';
        container.appendChild(fragment);
      }

      // Asynchronously refresh actual on-device count without delaying playlist cards render
      if (typeof SpotiDB !== 'undefined' && SpotiDB.count) {
        SpotiDB.count().then(offlineCount => {
          if (currentSeq !== playlistRenderSeq) return;
          const badgeEl = document.getElementById('offline-songs-count');
          if (badgeEl) badgeEl.innerText = offlineCount;
          const dlBadge = document.getElementById('user-pl-offline-badge-text');
          if (dlBadge) {
            const offPl = list.find(p => p.is_offline_playlist);
            const totalSynced = (offPl && offPl.track_count) || 0;
            if (totalSynced > 0 && totalSynced !== offlineCount) {
              dlBadge.innerText = `${totalSynced} synced • ${offlineCount} on device`;
            } else {
              dlBadge.innerText = `${offlineCount} on device`;
            }
          }
          if (offlineCount > 0 && typeof SpotiDB.getTracksMetadata === 'function') {
            SpotiDB.getTracksMetadata().then(meta => {
              if (currentSeq !== playlistRenderSeq) return;
              if (meta && meta.length > 0 && meta[0].thumbnail) {
                const offThumbEl = document.getElementById('user-pl-offline-thumb-img');
                if (offThumbEl && (!offThumbEl.src || offThumbEl.style.display === 'none')) {
                  offThumbEl.src = meta[0].thumbnail;
                  offThumbEl.style.display = 'block';
                  if (offThumbEl.nextElementSibling) offThumbEl.nextElementSibling.style.display = 'none';
                }
              }
            }).catch(() => {});
          }
        }).catch(() => {});
      }
    }

    let loadUserPlaylistsInflight = false;
    let loadUserPlaylistsPendingNext = false;
    let lastUserPlaylistsFetchAt = 0;

    async function loadUserPlaylists(force = false) {
      if (!force && (Date.now() - lastUserPlaylistsFetchAt < 1500) && userPlaylistsCache.length > 0) {
        return;
      }
      if (loadUserPlaylistsInflight) {
        loadUserPlaylistsPendingNext = true;
        return;
      }
      loadUserPlaylistsInflight = true;
      try {
        do {
          loadUserPlaylistsPendingNext = false;
          await _executeLoadUserPlaylists();
          lastUserPlaylistsFetchAt = Date.now();
        } while (loadUserPlaylistsPendingNext);
      } finally {
        loadUserPlaylistsInflight = false;
        loadUserPlaylistsPendingNext = false;
      }
    }

    async function _executeLoadUserPlaylists() {
      // 1. Instantly render from local cache so there is 0ms delay and no blank screen
      const cached = getLocalPlaylists();
      if (cached && cached.length > 0) {
        await renderUserPlaylistsDOM(cached);
      } else {
        const container = document.getElementById('user-playlists-grid');
        if (container && (!container.children || container.children.length === 0)) {
          container.innerHTML = '<div class="col-span-full py-6 text-center text-gray-400 text-sm">Loading playlists...</div>';
        }
      }

      // 2. Refresh with server playlists if online
      if (navigator.onLine && localStorage.getItem('spoti_token')) {
        try {
          const res = await authFetch('/api/user-playlists', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            let serverPlaylists = data.playlists || [];
            
            // Smart Merge: Keep all server playlists, and preserve any playlists in local cache
            // that aren't on the server yet (e.g. newly created or offline)
            const localPlaylists = getLocalPlaylists();
            const merged = [...serverPlaylists];
            for (const lp of localPlaylists) {
              if (lp && lp.id && !merged.some(p => p.id === lp.id)) {
                merged.push(lp);
              }
            }
            saveLocalPlaylists(merged);
            await renderUserPlaylistsDOM(merged);
          }
        } catch (err) {
          console.warn("Online playlist fetch failed, relying on cache:", err);
          if (!cached || cached.length === 0) {
            await renderUserPlaylistsDOM(getLocalPlaylists());
          }
        }
      } else if (!cached || cached.length === 0) {
        await renderUserPlaylistsDOM(getLocalPlaylists());
      }
    }

    // Modal: Create Playlist
    function openCreatePlaylistModal(fromAddModal = false) {
      if (!currentUser) {
        const cachedUser = localStorage.getItem('spoti_user');
        if (cachedUser) {
          try { currentUser = JSON.parse(cachedUser); } catch (e) {}
        }
      }
      if (!currentUser && navigator.onLine) {
        showToast("Please log in to create custom playlists");
        openAuthModal('login');
        return;
      }
      if (!currentUser) {
        currentUser = { id: 'guest', username: 'Guest' };
      }
      if (fromAddModal) closeAddToPlaylistModal();
      document.getElementById('new-pl-name').value = '';
      document.getElementById('new-pl-desc').value = '';
      document.getElementById('create-playlist-modal').classList.remove('hidden');
      setTimeout(() => document.getElementById('new-pl-name').focus(), 100);
    }

    function closeCreatePlaylistModal() {
      document.getElementById('create-playlist-modal').classList.add('hidden');
    }

    let isCreatingPlaylist = false;
    async function submitCreatePlaylist() {
      if (isCreatingPlaylist) return;
      isCreatingPlaylist = true;
      const submitBtn = document.querySelector("button[onclick='submitCreatePlaylist()']");
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add('opacity-50', 'pointer-events-none');
      }
      try {
        if (!currentUser) {
          const cachedUser = localStorage.getItem('spoti_user');
          if (cachedUser) {
            try { currentUser = JSON.parse(cachedUser); } catch (e) {}
          }
          if (!currentUser) currentUser = { id: 'guest', username: 'Guest' };
        }
        const name = document.getElementById('new-pl-name').value.trim();
        const desc = document.getElementById('new-pl-desc').value.trim();
        if (!name) {
          showToast("Please enter a playlist name");
          return;
        }

        let createdPl = null;
        let isOfflineCreated = false;

        if (navigator.onLine && localStorage.getItem('spoti_token')) {
          try {
            const res = await authFetch('/api/user-playlists', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: name, description: desc })
            });
            if (res.ok) {
              createdPl = await res.json();
              createdPl.is_user_playlist = true;
              createdPl.is_system = false;
            } else {
              isOfflineCreated = true;
            }
          } catch (e) {
            console.warn("Online playlist creation failed, creating locally:", e);
            isOfflineCreated = true;
          }
        } else {
          isOfflineCreated = true;
        }

        if (isOfflineCreated || !createdPl) {
          const localId = 'pl_local_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
          createdPl = {
            id: localId,
            title: name,
            description: desc,
            is_user_playlist: true,
            is_system: false,
            is_local: true,
            track_count: 0,
            thumbnail: '',
            tracks: []
          };
          const playlists = getLocalPlaylists();
          playlists.push(createdPl);
          saveLocalPlaylists(playlists);
          savePlaylistDetailCache(localId, []);
          queuePlaylistOp({
            op: 'create_playlist',
            localId: localId,
            name: name,
            description: desc
          });
        } else {
          const playlists = getLocalPlaylists();
          const existingIdx = playlists.findIndex(p => p.id === createdPl.id);
          if (existingIdx >= 0) {
            playlists[existingIdx] = createdPl;
          } else {
            playlists.push(createdPl);
          }
          saveLocalPlaylists(playlists);
          savePlaylistDetailCache(createdPl.id, createdPl.tracks || []);
        }

        closeCreatePlaylistModal();
        showToast(isOfflineCreated ? `Playlist "${createdPl.title}" created (Offline)` : `Playlist "${createdPl.title}" created!`);

        // Immediately navigate to Library tab and Playlists subtab so user sees the new playlist right away
        switchTab('library');
        switchLibrarySubtab('playlists', true);

        // Render local cache immediately so the user sees the new playlist with 0ms delay
        renderUserPlaylistsDOM(getLocalPlaylists());

        // If there was a track waiting to be added, add it immediately
        if (trackPendingAddToPlaylist) {
          const pendingTrack = trackPendingAddToPlaylist;
          trackPendingAddToPlaylist = null;
          await addTrackToSpecificPlaylist(createdPl.id, pendingTrack, createdPl.title);
        }

        await loadUserPlaylists();
      } finally {
        isCreatingPlaylist = false;
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.classList.remove('opacity-50', 'pointer-events-none');
        }
      }
    }

    // -------------------------------------------------------------
    // Unified Download & Add to Playlist Modal
    // -------------------------------------------------------------
    function promptDownloadTrack(track) {
      if (!track) return;
      trackPendingAddToPlaylist = { ...track, original_id: track.id };
      const titleEl = document.getElementById('add-modal-song-title');
      if (titleEl) {
        titleEl.innerText = `${track.title} • ${track.artist || 'Unknown'}`;
      }
      renderAddToPlaylistList();
      document.getElementById('add-to-playlist-modal').classList.remove('hidden');
    }

    // Alias for backwards compatibility
    const promptAddToPlaylist = promptDownloadTrack;

    function promptDownloadCurrentTrack() {
      if (currentTrack) promptDownloadTrack(currentTrack);
    }

    function openCurrentTrackContextMenu() {
      if (currentTrack) openTrackContextMenu(currentTrack);
    }

    function goBackFromPlaylist() {
      switchTab(activePlaylistIsUser ? 'library' : 'home');
    }

    async function ensureTrackHasYtId(track) {
      if (track.id && track.id.length === 11 && !track.id.startsWith('ext_')) {
        return track.id;
      }
      if (!navigator.onLine) {
        return track.id;
      }
      try {
        const res = await authFetch(`/api/resolve?title=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(track.artist || '')}`, {}, 15000);
        const data = await res.json();
        if (data && data.track && data.track.id) {
          track.id = data.track.id;
          return data.track.id;
        }
      } catch (err) {
        console.warn("Resolve error during download:", err);
      }
      return track.id;
    }

    async function confirmQuickDownload() {
      if (!trackPendingAddToPlaylist) return;
      const t = trackPendingAddToPlaylist;
      const originalId = t.original_id || t.id;
      closeAddToPlaylistModal();

      // Immediately show progress feedback on the card in Explore or Search
      updateDownloadProgressUI(originalId, 5, 'downloading', originalId);

      const ytId = await ensureTrackHasYtId(t);
      if (ytId && ytId !== originalId) {
        document.querySelectorAll(`[data-dl-btn="${originalId}"]`).forEach(el => {
          el.setAttribute('data-dl-btn', ytId);
          el.setAttribute('data-dl-orig', originalId);
        });
      }

      // Sync to central user library in PocketBase
      syncSingleTrackToLibrary({
        id: ytId || t.id,
        title: t.title,
        artist: t.artist,
        duration: t.duration || '',
        thumbnail: t.thumbnail || '',
        album: t.album || '',
        source: 'download'
      });

      downloadSingleTrack(t.id, t.title, t.artist, t.thumbnail, originalId);
      trackPendingAddToPlaylist = null;
    }

    function closeAddToPlaylistModal() {
      document.getElementById('add-to-playlist-modal').classList.add('hidden');
    }

    async function renderAddToPlaylistList() {
      const container = document.getElementById('add-modal-playlists-list');
      container.innerHTML = '<div class="text-center py-4 text-gray-400 text-xs">Loading playlists...</div>';

      let playlists = [];
      if (navigator.onLine && localStorage.getItem('spoti_token')) {
        try {
          const res = await authFetch('/api/user-playlists', { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            let serverPlaylists = data.playlists || [];
            
            // Smart Merge: Keep all server playlists, and preserve any local playlists
            const localPlaylists = getLocalPlaylists();
            const merged = [...serverPlaylists];
            for (const lp of localPlaylists) {
              if (lp && lp.id && !merged.some(p => p.id === lp.id)) {
                merged.push(lp);
              }
            }
            playlists = merged;
            saveLocalPlaylists(playlists);
            userPlaylistsCache = playlists;
          } else {
            playlists = getLocalPlaylists();
          }
        } catch (e) {
          playlists = getLocalPlaylists();
        }
      } else {
        playlists = getLocalPlaylists();
      }

      userPlaylistsCache = playlists;
      const seenModalPlIds = new Set();
      const customPlaylists = playlists.filter(pl => {
        if (!pl || !pl.id || !pl.is_user_playlist || pl.is_system) return false;
        if (seenModalPlIds.has(pl.id)) return false;
        seenModalPlIds.add(pl.id);
        return true;
      });
      container.innerHTML = '';

      if (customPlaylists.length === 0) {
        container.innerHTML = '<div class="text-center py-3 text-gray-500 text-xs">No custom playlists yet. Use "+ Create New Playlist" above!</div>';
        return;
      }

      customPlaylists.forEach(pl => {
        const row = document.createElement('div');
        row.className = "spoti-row";
        row.onclick = () => addTrackToSpecificPlaylist(pl.id, trackPendingAddToPlaylist, pl.title);
        row.innerHTML = `
          <div class="relative w-10 h-10 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
            ${pl.thumbnail ? `<img src="${pl.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="pl">` : ''}
            <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${pl.thumbnail ? 'display:none;' : ''}">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-white line-clamp-1">${escapeHtml(pl.title)}</div>
            <div class="text-[11px] text-zinc-400">${pl.track_count || 0} songs</div>
          </div>
          <span class="text-xs text-white font-medium px-2.5 py-1 rounded-full border border-white/[0.12] flex items-center gap-1">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg> Add
          </span>
        `;
        container.appendChild(row);
      });
    }

    async function addTrackToSpecificPlaylist(playlistId, track, playlistName) {
      if (!track) return;
      const originalId = track.original_id || track.id;
      try {
        updateDownloadProgressUI(originalId, 5, 'downloading', originalId);
        const ytId = await ensureTrackHasYtId(track);
        if (ytId && ytId !== originalId) {
          document.querySelectorAll(`[data-dl-btn="${originalId}"]`).forEach(el => {
            el.setAttribute('data-dl-btn', ytId);
            el.setAttribute('data-dl-orig', originalId);
          });
        }

        // Clean thumbnail to avoid storing 50KB+ base64 data URIs into localStorage
        let safeThumb = track.thumbnail || '';
        if (safeThumb.startsWith('data:') || safeThumb.length > 2000) {
          safeThumb = track.remote_thumbnail || '';
        }

        // 1. Update local cache immediately
        let cachedTracks = getPlaylistDetailCache(playlistId) || [];
        if (!cachedTracks.some(t => t.id === track.id || (originalId && t.id === originalId) || (t.original_id && t.original_id === originalId))) {
          cachedTracks.push({
            id: track.id,
            original_id: originalId,
            title: track.title,
            artist: track.artist,
            duration: track.duration || '',
            thumbnail: safeThumb,
            album: track.album || ''
          });
          savePlaylistDetailCache(playlistId, cachedTracks);
        }

        // Update playlist meta (track count and thumbnail)
        let playlists = getLocalPlaylists();
        const plIdx = playlists.findIndex(p => p.id === playlistId);
        if (plIdx !== -1) {
          playlists[plIdx].track_count = cachedTracks.length;
          if (!playlists[plIdx].thumbnail && safeThumb) {
            playlists[plIdx].thumbnail = safeThumb;
          }
          saveLocalPlaylists(playlists);
        }

        closeAddToPlaylistModal();

        // 2. Sync to PocketBase server or queue for sync
        if (navigator.onLine && !playlistId.startsWith('pl_local_') && localStorage.getItem('spoti_token')) {
          try {
            const res = await authFetch(`/api/user-playlists/${playlistId}/tracks`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: track.id,
                title: track.title,
                artist: track.artist,
                duration: track.duration || '',
                thumbnail: safeThumb,
                album: track.album || ''
              })
            });
            if (!res.ok) {
              console.warn(`Server rejected track addition (${res.status}), queued for sync`);
              queuePlaylistOp({ op: 'add_track', playlistId: playlistId, track: { ...track, thumbnail: safeThumb } });
            }
          } catch (netErr) {
            console.warn("Network error adding track to server, queued:", netErr);
            queuePlaylistOp({ op: 'add_track', playlistId: playlistId, track: { ...track, thumbnail: safeThumb } });
          }
        } else {
          queuePlaylistOp({ op: 'add_track', playlistId: playlistId, track: { ...track, thumbnail: safeThumb } });
        }

        // 3. Sync to central user library in PocketBase
        syncSingleTrackToLibrary({
          id: ytId || track.id,
          original_id: originalId,
          title: track.title,
          artist: track.artist,
          duration: track.duration || '',
          thumbnail: safeThumb,
          album: track.album || '',
          source: 'playlist'
        });

        // 4. Start device IndexedDB download simultaneously if not downloaded
        downloadSingleTrack(track.id, track.title, track.artist, safeThumb, originalId);
        trackPendingAddToPlaylist = null;
        showToast(`Added to ${playlistName}${navigator.onLine ? '' : ' (Offline)'}`);

        if (activePlaylistId === playlistId) {
          openPlaylist(playlistId, true);
        }
        loadUserPlaylists();
      } catch (e) {
        console.error("addTrackToSpecificPlaylist error:", e);
        showToast("Failed to save track to playlist");
        updateDownloadProgressUI(originalId, 0, 'error', originalId);
      }
    }

    async function removeTrackFromCustomPlaylist(playlistId, trackId, event) {
      if (event) event.stopPropagation();
      try {
        // 1. Update local cache immediately
        let cachedTracks = getPlaylistDetailCache(playlistId) || [];
        cachedTracks = cachedTracks.filter(t => t.id !== trackId && t.original_id !== trackId);
        savePlaylistDetailCache(playlistId, cachedTracks);

        let playlists = getLocalPlaylists();
        const plIdx = playlists.findIndex(p => p.id === playlistId);
        if (plIdx !== -1) {
          playlists[plIdx].track_count = cachedTracks.length;
          if (cachedTracks.length > 0 && cachedTracks[0].thumbnail) {
            playlists[plIdx].thumbnail = cachedTracks[0].thumbnail;
          }
          saveLocalPlaylists(playlists);
        }

        // 2. Handle sync
        if (playlistId.startsWith('pl_local_')) {
          let ops = getPendingPlaylistOps();
          ops = ops.filter(op => !(op.op === 'add_track' && op.playlistId === playlistId && op.track && (op.track.id === trackId || op.track.original_id === trackId)));
          savePendingPlaylistOps(ops);
        } else if (navigator.onLine && localStorage.getItem('spoti_token')) {
          try {
            const delRes = await authFetch(`/api/user-playlists/${playlistId}/tracks/${trackId}`, { method: 'DELETE' });
            if (!delRes.ok && delRes.status !== 404) {
              queuePlaylistOp({ op: 'remove_track', playlistId: playlistId, trackId: trackId });
            }
          } catch (netErr) {
            queuePlaylistOp({ op: 'remove_track', playlistId: playlistId, trackId: trackId });
          }
        } else {
          queuePlaylistOp({ op: 'remove_track', playlistId: playlistId, trackId: trackId });
        }

        showToast("Track removed from playlist");
        openPlaylist(playlistId, true);
        loadUserPlaylists();
      } catch (e) {
        showToast("Failed to remove track");
      }
    }

    async function deleteCurrentCustomPlaylist() {
      if (!activePlaylistId || !confirm("Are you sure you want to delete this playlist?")) return;
      try {
        const deletedId = activePlaylistId;

        // 1. Update local cache immediately
        let playlists = getLocalPlaylists();
        playlists = playlists.filter(p => p.id !== deletedId);
        saveLocalPlaylists(playlists);
        localStorage.removeItem('spoti_pl_tracks_' + deletedId);

        // 2. Handle sync
        if (deletedId.startsWith('pl_local_')) {
          let ops = getPendingPlaylistOps();
          ops = ops.filter(op => !(op.localId === deletedId || op.playlistId === deletedId));
          savePendingPlaylistOps(ops);
        } else if (navigator.onLine && localStorage.getItem('spoti_token')) {
          try {
            await authFetch(`/api/user-playlists/${deletedId}`, { method: 'DELETE' });
          } catch (netErr) {
            queuePlaylistOp({ op: 'delete_playlist', playlistId: deletedId });
          }
        } else {
          queuePlaylistOp({ op: 'delete_playlist', playlistId: deletedId });
        }

        showToast("Playlist deleted");
        activePlaylistId = null;
        activePlaylistIsUser = false;
        switchTab('library');
        loadUserPlaylists();
      } catch (e) {
        console.error("Error deleting playlist:", e);
        showToast("Failed to delete playlist");
      }
    }

    // -------------------------------------------------------------
    // Click-to-Play Resolver (Fast YouTube Search + yt-dlp)
    // -------------------------------------------------------------
    async function resolveAndPlayTrack(item, listContext = [], cardElement = null) {
      if (!item) return;

      // If item already has a verified 11-char YouTube video ID
      if (item.yt_id || (item.id && !item.id.startsWith('ext_') && item.id.length === 11)) {
        const playItem = {
          id: item.yt_id || item.id,
          title: item.title,
          artist: item.artist,
          thumbnail: item.thumbnail,
          duration: item.duration || '--:--'
        };
        playTrackFromList(playItem, listContext, 'explore', item.source || 'Explore');
        return;
      }

      // Visual feedback on card
      let originalHtml = '';
      let playIndicator = null;
      if (cardElement) {
        cardElement.classList.add('opacity-75');
        playIndicator = cardElement.querySelector('.play-indicator-slot');
        if (playIndicator) {
          originalHtml = playIndicator.innerHTML;
          playIndicator.innerHTML = '<div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>';
          playIndicator.classList.remove('opacity-0');
        }
      }

      try {
        const res = await authFetch(`/api/resolve?title=${encodeURIComponent(item.title)}&artist=${encodeURIComponent(item.artist || '')}`, {}, 15000);
        const data = await res.json();
        if (data && data.track && data.track.id) {
          item.yt_id = data.track.id;
          item.id = data.track.id;
          const playItem = {
            id: data.track.id,
            title: item.title,
            artist: item.artist || data.track.artist,
            thumbnail: item.thumbnail || data.track.thumbnail,
            duration: data.track.duration || '--:--'
          };
          await playTrackFromList(playItem, listContext, 'explore', item.source || 'Explore');
        } else {
          showToast('Could not match song on YouTube');
        }
      } catch (err) {
        console.error('Resolve error:', err);
        showToast('Error resolving song on YouTube');
      } finally {
        if (cardElement) {
          cardElement.classList.remove('opacity-75');
          if (playIndicator && originalHtml) {
            playIndicator.innerHTML = originalHtml;
            playIndicator.classList.add('opacity-0');
          }
        }
      }
    }

    // -------------------------------------------------------------
    // Home / Explore (Trending, Billboard Hot 100, New Releases, Genres)
    // -------------------------------------------------------------
    let allTrendingTracks = [];
    let trendingVisibleCount = 10;

    let allBillboardTracks = [];
    let billboardVisibleCount = 10;

    function renderTrendingCards() {
      const trendingContainer = document.getElementById('trending-container');
      const countBadge = document.getElementById('trending-count-badge');
      const viewMoreWrap = document.getElementById('trending-view-more-wrap');
      if (!trendingContainer) return;

      trendingContainer.innerHTML = '';
      const visible = allTrendingTracks.slice(0, trendingVisibleCount);

      visible.forEach((track, i) => {
        const card = document.createElement('div');
        card.className = "spoti-row group";
        card.onclick = () => resolveAndPlayTrack(track, allTrendingTracks, card);
        const rankNum = String(track.rank || (i + 1)).padStart(2, '0');
        card.innerHTML = `
          <span class="w-5 text-right text-xs font-mono-time text-zinc-500 shrink-0">${rankNum}</span>
          <div class="relative w-12 h-12 rounded-lg overflow-hidden bg-white/[0.04] shrink-0">
            <img src="${track.thumbnail}" class="w-full h-full object-cover" alt="thumb" loading="lazy">
            <div class="play-indicator-slot absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
              <svg class="w-4 h-4 fill-white ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(track.title)}</span>${renderEqIndicatorHtml(track.id, track.title)}</div>
            <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(track.artist)}</div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${renderDownloadBtnHtml(track)}
            ${renderContextMenuBtnHtml(track)}
          </div>
        `;
        trendingContainer.appendChild(card);
      });

      if (viewMoreWrap) {
        if (trendingVisibleCount >= allTrendingTracks.length) {
          viewMoreWrap.classList.add('hidden');
        } else {
          viewMoreWrap.classList.remove('hidden');
          if (countBadge) countBadge.innerText = `${trendingVisibleCount} / ${allTrendingTracks.length}`;
        }
      }
    }

    function expandTrending() {
      trendingVisibleCount = Math.min(trendingVisibleCount + 10, allTrendingTracks.length);
      renderTrendingCards();
    }

    function renderBillboardCards() {
      const billboardContainer = document.getElementById('billboard-container');
      const countBadge = document.getElementById('billboard-count-badge');
      const viewMoreWrap = document.getElementById('billboard-view-more-wrap');
      if (!billboardContainer) return;

      billboardContainer.innerHTML = '';
      const visible = allBillboardTracks.slice(0, billboardVisibleCount);

      visible.forEach((track, i) => {
        const card = document.createElement('div');
        card.className = "spoti-row group";
        card.onclick = () => resolveAndPlayTrack(track, allBillboardTracks, card);
        const rawRank = track.rank || (i + 1);
        const rankNum = String(rawRank).padStart(2, '0');
        const rankTone = rawRank <= 3 ? "text-white font-semibold" : "text-zinc-500";

        card.innerHTML = `
          <span class="w-5 text-right text-xs font-mono-time ${rankTone} shrink-0">${rankNum}</span>
          <div class="relative w-12 h-12 rounded-lg overflow-hidden bg-white/[0.04] shrink-0">
            <img src="${track.thumbnail}" class="w-full h-full object-cover" alt="thumb" loading="lazy">
            <div class="play-indicator-slot absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
              <svg class="w-4 h-4 fill-white ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(track.title)}</span>${renderEqIndicatorHtml(track.id, track.title)}</div>
            <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(track.artist)}${track.weeks_on_chart ? ` · <span class="text-zinc-500 font-mono-time">${escapeHtml(track.weeks_on_chart)}w</span>` : ''}</div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${renderDownloadBtnHtml(track)}
            ${renderContextMenuBtnHtml(track)}
          </div>
        `;
        billboardContainer.appendChild(card);
      });

      if (viewMoreWrap) {
        if (billboardVisibleCount >= allBillboardTracks.length) {
          viewMoreWrap.classList.add('hidden');
        } else {
          viewMoreWrap.classList.remove('hidden');
          if (countBadge) countBadge.innerText = `${billboardVisibleCount} / ${allBillboardTracks.length}`;
        }
      }
    }

    function expandBillboard() {
      billboardVisibleCount = Math.min(billboardVisibleCount + 10, allBillboardTracks.length);
      renderBillboardCards();
    }

    async function loadTrending(force = false) {
      const trendingContainer = document.getElementById('trending-container');
      const billboardContainer = document.getElementById('billboard-container');
      const newReleasesContainer = document.getElementById('new-releases-container');
      const genresContainer = document.getElementById('genres-container');

      if (force) {
        try {
          triggerHaptic('light');
          await authFetch('/api/home/refresh', { method: 'POST' });
        } catch (err) {
          console.warn('Refresh request failed:', err);
        }
      }

      // Set skeleton loaders
      if (trendingContainer) {
        trendingContainer.innerHTML = `
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
        `;
      }
      if (billboardContainer) {
        billboardContainer.innerHTML = `
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
        `;
      }
      if (newReleasesContainer) {
        newReleasesContainer.innerHTML = `
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-16 rounded-2xl bg-white/5 animate-pulse"></div>
        `;
      }
      if (genresContainer) {
        genresContainer.innerHTML = `
          <div class="h-24 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-24 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-24 rounded-2xl bg-white/5 animate-pulse"></div>
          <div class="h-24 rounded-2xl bg-white/5 animate-pulse"></div>
        `;
      }

      try {
        const res = await fetch('/api/home');
        const data = await res.json();

        // 1. Render Trending (10 initial, expand on View More)
        allTrendingTracks = data.trending || [];
        trendingVisibleCount = 10;
        renderTrendingCards();

        // 2. Render Billboard (10 initial, expand on View More)
        allBillboardTracks = data.billboard || [];
        billboardVisibleCount = 10;
        renderBillboardCards();

        // 3. Render New Releases
        if (newReleasesContainer && data.new_releases) {
          newReleasesContainer.innerHTML = '';
          data.new_releases.forEach((track) => {
            const card = document.createElement('div');
            card.className = "spoti-row group";
            card.onclick = () => resolveAndPlayTrack(track, data.new_releases, card);
            card.innerHTML = `
              <div class="relative w-12 h-12 rounded-lg overflow-hidden bg-white/[0.04] shrink-0">
                <img src="${track.thumbnail}" class="w-full h-full object-cover" alt="thumb" loading="lazy">
                <div class="play-indicator-slot absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
                  <svg class="w-4 h-4 fill-white ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                </div>
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(track.title)}</span>${renderEqIndicatorHtml(track.id, track.title)}</div>
                <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(track.artist)}${track.release_date ? ` · <span class="text-zinc-500 font-mono-time">${escapeHtml(track.release_date)}</span>` : ''}</div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                ${renderDownloadBtnHtml(track)}
                ${renderContextMenuBtnHtml(track)}
              </div>
            `;
            newReleasesContainer.appendChild(card);
          });
        }

        // 4. Render Genres & Moods
        if (genresContainer && data.genres) {
          genresContainer.innerHTML = '';
          data.genres.forEach(g => {
            const card = document.createElement('div');
            card.className = "relative h-24 rounded-xl overflow-hidden p-3 flex flex-col justify-end cursor-pointer group active:scale-[0.98] transition border border-white/[0.08]";
            card.onclick = () => openGenreTracks(g);
            card.innerHTML = `
              <img src="${g.picture}" class="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition duration-500" alt="${escapeHtml(g.name)}" loading="lazy">
              <div class="absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-transparent"></div>
              <div class="relative">
                <div class="text-sm font-semibold text-white tracking-tight leading-tight">${escapeHtml(g.name)}</div>
                <div class="text-[11px] text-zinc-300 font-mono-time mt-0.5">${(g.tracks || []).length} tracks</div>
              </div>
            `;
            genresContainer.appendChild(card);
          });
        }

        // 5. Update timestamp badge
        if (data.last_updated) {
          const updateEl = document.getElementById('explore-last-updated');
          if (updateEl) {
            updateEl.textContent = `Updated ${data.last_updated.slice(5, 16)}`;
            updateEl.title = `Last refreshed from charts: ${data.last_updated}`;
          }
        }

      } catch (e) {
        if (!navigator.onLine || !lastServerReachableStatus) {
          enterOfflineMode();
        } else if (trendingContainer) {
          trendingContainer.innerHTML = `<div class="col-span-full py-8 text-center text-gray-400 text-sm">Failed to load explore feed. Tap refresh.</div>`;
        }
      }
    }

    function openGenreTracks(genre) {
      const drawer = document.getElementById('genre-tracks-drawer');
      const titleEl = document.getElementById('genre-drawer-title');
      const listEl = document.getElementById('genre-tracks-list');
      if (!drawer || !listEl) return;

      drawer.classList.remove('hidden');
      drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      titleEl.innerText = `${genre.name} — Top Tracks`;

      const tracks = genre.tracks || [];
      if (tracks.length === 0) {
        listEl.innerHTML = '<div class="text-xs text-gray-400 py-4 text-center">No tracks available for this genre.</div>';
        return;
      }

      listEl.innerHTML = '';
      tracks.forEach((t, i) => {
        const row = document.createElement('div');
        row.className = "spoti-row group";
        row.onclick = () => resolveAndPlayTrack(t, tracks, row);
        row.innerHTML = `
          <span class="w-5 text-right text-xs font-mono-time text-zinc-500 shrink-0">${String(i + 1).padStart(2, '0')}</span>
          <div class="relative w-11 h-11 rounded-lg overflow-hidden bg-white/[0.04] shrink-0">
            <img src="${t.thumbnail || genre.picture}" class="w-full h-full object-cover" alt="art" loading="lazy">
            <div class="play-indicator-slot absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
              <svg class="w-4 h-4 fill-white ml-0.5" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-xs font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(t.title)}</span>${renderEqIndicatorHtml(t.id, t.title)}</div>
            <div class="text-[11px] text-zinc-400 line-clamp-1">${escapeHtml(t.artist)}</div>
          </div>
          <span class="text-[11px] text-zinc-500 font-mono-time px-1">${t.duration || ''}</span>
          <div class="flex items-center gap-1 shrink-0">
            ${renderDownloadBtnHtml(t)}
            ${renderContextMenuBtnHtml(t)}
          </div>
        `;
        listEl.appendChild(row);
      });
    }

    function closeGenreDrawer() {
      const drawer = document.getElementById('genre-tracks-drawer');
      if (drawer) drawer.classList.add('hidden');
    }

    // -------------------------------------------------------------
    // Search Autocomplete & Search Execution
    // -------------------------------------------------------------
    let searchDebounceTimer = null;
    let currentSuggestions = [];
    let selectedSuggestionIdx = -1;

    function hideSearchSuggestions() {
      const dropdown = document.getElementById('search-suggestions-dropdown');
      if (dropdown) dropdown.classList.add('hidden');
      selectedSuggestionIdx = -1;
    }

    function onSearchInput(val) {
      clearTimeout(searchDebounceTimer);
      const query = (val || '').trim();
      if (!query || query.length < 1) {
        hideSearchSuggestions();
        return;
      }

      searchDebounceTimer = setTimeout(async () => {
        try {
          const res = await authFetch(`/api/search/suggestions?q=${encodeURIComponent(query)}`, {}, 6000);
          if (!res.ok) return;
          const data = await res.json();
          renderSearchSuggestions(data.suggestions || []);
        } catch (e) {
          hideSearchSuggestions();
        }
      }, 220);
    }

    function renderSearchSuggestions(suggestions) {
      const dropdown = document.getElementById('search-suggestions-dropdown');
      if (!dropdown) return;
      currentSuggestions = suggestions || [];
      selectedSuggestionIdx = -1;

      if (currentSuggestions.length === 0) {
        dropdown.classList.add('hidden');
        return;
      }

      dropdown.innerHTML = '';
      currentSuggestions.forEach((s, idx) => {
        const item = document.createElement('div');
        item.id = `search-sug-${idx}`;
        item.className = "px-4 py-2.5 text-xs text-zinc-200 hover:bg-white/[0.06] flex items-center gap-3 cursor-pointer transition min-h-[44px]";
        item.innerHTML = `
          <svg class="w-3.5 h-3.5 text-zinc-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
          <span class="line-clamp-1 flex-1 font-medium">${escapeHtml(s)}</span>
        `;
        item.onclick = () => selectSuggestion(s);
        dropdown.appendChild(item);
      });

      dropdown.classList.remove('hidden');
    }

    function selectSuggestion(text) {
      const input = document.getElementById('search-input');
      if (input) input.value = text;
      hideSearchSuggestions();
      performSearch();
    }

    function handleSearchKeydown(event) {
      const dropdown = document.getElementById('search-suggestions-dropdown');
      const isDropdownVisible = dropdown && !dropdown.classList.contains('hidden');

      if (event.key === 'ArrowDown' && isDropdownVisible) {
        event.preventDefault();
        selectedSuggestionIdx = Math.min(selectedSuggestionIdx + 1, currentSuggestions.length - 1);
        highlightSuggestion(selectedSuggestionIdx);
        return;
      }

      if (event.key === 'ArrowUp' && isDropdownVisible) {
        event.preventDefault();
        selectedSuggestionIdx = Math.max(selectedSuggestionIdx - 1, -1);
        highlightSuggestion(selectedSuggestionIdx);
        return;
      }

      if (event.key === 'Enter') {
        if (isDropdownVisible && selectedSuggestionIdx >= 0 && currentSuggestions[selectedSuggestionIdx]) {
          event.preventDefault();
          selectSuggestion(currentSuggestions[selectedSuggestionIdx]);
          return;
        }
        hideSearchSuggestions();
        performSearch();
        return;
      }

      if (event.key === 'Escape') {
        hideSearchSuggestions();
      }
    }

    function highlightSuggestion(index) {
      currentSuggestions.forEach((_, i) => {
        const el = document.getElementById(`search-sug-${i}`);
        if (!el) return;
        if (i === index) {
          el.classList.add('bg-white/15', 'text-white');
          el.scrollIntoView({ block: 'nearest' });
        } else {
          el.classList.remove('bg-white/15', 'text-white');
        }
      });
    }

    // Dismiss suggestions when clicking outside
    document.addEventListener('click', (e) => {
      const wrapper = document.getElementById('search-input-wrapper');
      if (wrapper && !wrapper.contains(e.target)) {
        hideSearchSuggestions();
      }
    });

    function setSearchFilter(filter) {
      currentSearchFilter = filter;
      const songsBtn = document.getElementById('filter-songs');
      const playlistsBtn = document.getElementById('filter-playlists');
      if (songsBtn) songsBtn.setAttribute('data-active', filter === 'songs' ? 'true' : 'false');
      if (playlistsBtn) playlistsBtn.setAttribute('data-active', filter === 'playlists' ? 'true' : 'false');
      hideSearchSuggestions();
      performSearch();
    }

    async function performSearch() {
      hideSearchSuggestions();
      const q = document.getElementById('search-input').value.trim();
      if (!q) return;
      const resContainer = document.getElementById('search-results');
      resContainer.innerHTML = '<div class="text-center py-10 text-gray-400 text-sm">Searching...</div>';

      try {
        const res = await authFetch(`/api/search?q=${encodeURIComponent(q)}&filter_type=${currentSearchFilter}`, {}, 15000);
        if (!res.ok) throw new Error(`Search returned ${res.status}`);
        const data = await res.json();
        resContainer.innerHTML = '';

        if (!data.results || data.results.length === 0) {
          resContainer.innerHTML = '<div class="text-center py-10 text-gray-400 text-sm">No results found.</div>';
          return;
        }

        data.results.forEach(item => {
          const row = document.createElement('div');
          row.className = "spoti-row";
          
          if (item.type === 'playlist') {
            row.onclick = () => openPlaylist(item.id, false);
            row.innerHTML = `
              <img src="${item.thumbnail}" class="w-12 h-12 rounded-lg object-cover shrink-0 bg-white/[0.04]" alt="thumb">
              <div class="min-w-0 flex-1">
                <div class="text-sm font-medium text-white line-clamp-1">${escapeHtml(item.title)}</div>
                <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">Playlist · ${escapeHtml(item.artist)}</div>
              </div>
              <svg class="w-4 h-4 text-zinc-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"/></svg>
            `;
          } else {
            const isLiked = userLikedTrackIds.has(item.id);
            registerTrack(item);
            row.onclick = () => playTrackFromList(item, [item], 'search', 'Search: ' + item.title);
            row.innerHTML = `
              <div class="relative w-12 h-12 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
                ${item.thumbnail ? `<img src="${item.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="art">` : ''}
                <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${item.thumbnail ? 'display:none;' : ''}">
                  <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
                </div>
              </div>
              <div class="min-w-0 flex-1">
                <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(item.title)}</span>${renderEqIndicatorHtml(item.id, item.title)}</div>
                <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(item.artist)}${item.duration ? ` · <span class="font-mono-time text-zinc-500">${escapeHtml(item.duration)}</span>` : ''}</div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button data-action="toggle-like" data-track-id="${escapeHtml(item.id)}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full hover:bg-white/10 transition ${isLiked ? 'text-rose-500' : 'text-zinc-400 hover:text-rose-400'}" title="Like">
                  <svg class="w-4 h-4" ${isLiked ? 'fill="currentColor"' : 'fill="none"'} stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>
                </button>
                ${renderDownloadBtnHtml(item)}
                ${renderContextMenuBtnHtml(item)}
              </div>
            `;
          }
          resContainer.appendChild(row);
        });
      } catch (e) {
        resContainer.innerHTML = '<div class="text-center py-10 text-red-400 text-sm">Search failed.</div>';
      }
    }

    // -------------------------------------------------------------
    // Playlist View (Both YouTube, User Custom & Device Offline Playlists)
    // -------------------------------------------------------------
    function getTrackSavedTimestampMs(track) {
      if (!track) return 0;
      if (typeof track.saved_at_ms === 'number' && Number.isFinite(track.saved_at_ms) && track.saved_at_ms > 0) {
        return track.saved_at_ms;
      }
      if (typeof track.savedAt === 'number' && Number.isFinite(track.savedAt) && track.savedAt > 0) {
        return track.savedAt;
      }
      if (typeof track.saved_at === 'string' && track.saved_at.trim()) {
        let iso = track.saved_at.trim().replace(' ', 'T');
        if (!iso.endsWith('Z') && !/[+-]\d{2}:\d{2}$/.test(iso.slice(10))) {
          iso += 'Z';
        }
        const parsed = Date.parse(iso);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
      return 0;
    }

    let isBatchLibrarySyncing = false;
    async function syncLibraryTracksChronologically(tracks) {
      if (isBatchLibrarySyncing || !tracks || tracks.length === 0) return;
      if (!navigator.onLine || !localStorage.getItem('spoti_token')) return;
      isBatchLibrarySyncing = true;
      try {
        // Sync oldest-first so PocketBase `created` timestamps match chronological download order
        const ordered = [...tracks].sort((a, b) => getTrackSavedTimestampMs(a) - getTrackSavedTimestampMs(b));
        for (const t of ordered) {
          await syncSingleTrackToLibrary(t);
        }
        await syncPendingLibraryOps();
      } catch (e) {
        console.warn("Sequential library sync error:", e);
      } finally {
        isBatchLibrarySyncing = false;
      }
    }

    async function getMergedDownloadedTracks(syncMissing = false) {
      const offlineTracks = await SpotiDB.getTracksMetadata();
      const offlineMap = new Map();
      offlineTracks.forEach(t => {
        if (t && t.id) offlineMap.set(t.id, t);
      });

      let serverTracks = [];
      if (navigator.onLine && localStorage.getItem('spoti_token')) {
        try {
          const res = await authFetch('/api/library/tracks');
          if (res.ok) {
            const data = await res.json();
            serverTracks = data.tracks || [];
          }
        } catch (e) {
          console.warn("Could not fetch server library tracks:", e);
        }
      }

      const mergedTracks = [];
      const seenIds = new Set();
      const unsyncedOffline = [];

      for (const st of serverTracks) {
        if (!st || !st.id || seenIds.has(st.id)) continue;
        seenIds.add(st.id);
        const local = offlineMap.get(st.id);
        const serverTs = getTrackSavedTimestampMs(st);
        const localTs = local ? getTrackSavedTimestampMs(local) : 0;
        const canonicalTs = Math.max(localTs, serverTs);
        mergedTracks.push({
          ...st,
          isOnDevice: !!local,
          sizeFormatted: local ? local.sizeFormatted : null,
          savedAt: canonicalTs,
          saved_at_ms: canonicalTs
        });
      }

      for (const ot of offlineTracks) {
        if (!ot || !ot.id || seenIds.has(ot.id)) continue;
        seenIds.add(ot.id);
        const localTs = getTrackSavedTimestampMs(ot);
        mergedTracks.push({
          ...ot,
          isOnDevice: true,
          sizeFormatted: ot.sizeFormatted,
          savedAt: localTs,
          saved_at_ms: localTs
        });
        unsyncedOffline.push(ot);
      }

      mergedTracks.sort((a, b) => {
        const diff = (b.savedAt || 0) - (a.savedAt || 0);
        if (diff !== 0) return diff;
        return String(b.id || '').localeCompare(String(a.id || ''));
      });

      if (syncMissing && unsyncedOffline.length > 0 && navigator.onLine && localStorage.getItem('spoti_token')) {
        syncLibraryTracksChronologically(unsyncedOffline);
      }

      return mergedTracks;
    }

    let playlistDetailSeq = 0;
    let cachedMergedDownloadedTracks = [];
    let downloadsFilterMode = 'all';
    let downloadsSearchQuery = '';
    let downloadsSortMode = 'newest';

    function setDownloadsFilter(mode) {
      downloadsFilterMode = mode === 'device' ? 'device' : 'all';
      const allBtn = document.getElementById('dl-filter-all');
      const devBtn = document.getElementById('dl-filter-device');
      if (allBtn) allBtn.setAttribute('data-active', downloadsFilterMode === 'all' ? 'true' : 'false');
      if (devBtn) devBtn.setAttribute('data-active', downloadsFilterMode === 'device' ? 'true' : 'false');
      renderDownloadedSongsRows();
    }

    function onDownloadsSearchInput(val) {
      downloadsSearchQuery = (val || '').trim().toLowerCase();
      renderDownloadedSongsRows();
    }

    function onDownloadsSortChange(val) {
      downloadsSortMode = val || 'newest';
      renderDownloadedSongsRows();
    }

    function renderDownloadedSongsRows() {
      const trackList = document.getElementById('playlist-tracks-container');
      if (!trackList) return;
      let filtered = [...cachedMergedDownloadedTracks];
      if (downloadsFilterMode === 'device') {
        filtered = filtered.filter(t => t.isOnDevice);
      }
      if (downloadsSearchQuery) {
        filtered = filtered.filter(t =>
          (t.title || '').toLowerCase().includes(downloadsSearchQuery) ||
          (t.artist || '').toLowerCase().includes(downloadsSearchQuery)
        );
      }
      if (downloadsSortMode === 'oldest') {
        filtered.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0) || String(a.id || '').localeCompare(String(b.id || '')));
      } else if (downloadsSortMode === 'title') {
        filtered.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
      } else if (downloadsSortMode === 'artist') {
        filtered.sort((a, b) => String(a.artist || '').localeCompare(String(b.artist || '')));
      } else {
        filtered.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0) || String(b.id || '').localeCompare(String(a.id || '')));
      }

      if (filtered.length === 0) {
        trackList.innerHTML = '<div class="text-center py-12 text-gray-500 text-xs">No matching downloaded songs.</div>';
        return;
      }

      const fragment = document.createDocumentFragment();
      filtered.forEach((t, i) => {
        registerTrack(t);
        const tid = escapeHtml(t.id);
        const row = document.createElement('div');
        row.className = "spoti-row";
        row.onclick = () => playTrackFromList(t, filtered, 'playlist', 'Downloaded Songs');

        const badgeMarkup = t.isOnDevice
          ? `<span class="text-[11px] text-emerald-400 font-medium inline-flex items-center gap-1"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>On Device</span>`
          : `<span class="text-[11px] text-zinc-500 font-medium">Synced</span>`;

        const saveOfflineBtnHtml = t.isOnDevice ? '' : `
            <button data-action="save-offline" data-track-id="${tid}" data-dl-btn="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-300 hover:text-white hover:bg-white/10 transition" title="Download to Device" aria-label="Download to Device">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            </button>`;

        row.innerHTML = `
          <span class="text-xs font-mono-time text-zinc-500 w-5 text-right shrink-0">${String(i + 1).padStart(2, '0')}</span>
          <div class="relative w-10 h-10 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
            ${t.thumbnail ? `<img src="${safeUrl(t.thumbnail)}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="art">` : ''}
            <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${t.thumbnail ? 'display:none;' : ''}">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(t.title)}</span>${renderEqIndicatorHtml(t.id, t.title)}</div>
            <div class="text-xs text-zinc-400 line-clamp-1 flex items-center gap-2 mt-0.5">
              <span class="truncate max-w-[120px]">${escapeHtml(t.artist || 'Unknown')}</span>
              <span>·</span>
              ${badgeMarkup}
            </div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${saveOfflineBtnHtml}
            <button data-action="add-to-playlist" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-300 hover:text-white hover:bg-white/10 transition" title="Add to Playlist">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
            </button>
            ${renderContextMenuBtnHtml(t)}
            <button data-action="delete-offline" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-400 hover:text-red-400 hover:bg-white/10 transition" title="Delete Track">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
            </button>
          </div>
        `;
        fragment.appendChild(row);
      });
      if (typeof trackList.replaceChildren === 'function') {
        trackList.replaceChildren(fragment);
      } else {
        trackList.innerHTML = '';
        trackList.appendChild(fragment);
      }
    }

    async function openPlaylist(playlistId, isUserPlaylist = false) {
      const currentDetailSeq = ++playlistDetailSeq;
      activePlaylistId = playlistId;
      activePlaylistIsUser = isUserPlaylist;
      switchTab('playlist');
      const trackList = document.getElementById('playlist-tracks-container');
      trackList.innerHTML = '<div class="text-center py-10 text-gray-400 text-sm">Loading playlist tracks...</div>';

      const filterBar = document.getElementById('pl-filter-bar');
      if (filterBar) {
        filterBar.classList.toggle('hidden', playlistId !== 'user_pl_offline_downloads');
      }

      const customBadge = document.getElementById('pl-custom-badge');
      const deleteBtn = document.getElementById('pl-delete-btn');
      const isSystemVirtual = playlistId.startsWith('user_pl_offline') || playlistId.startsWith('user_pl_liked');
      if (isUserPlaylist && !isSystemVirtual) {
        customBadge.classList.remove('hidden');
        deleteBtn.classList.remove('hidden');
      } else {
        customBadge.classList.add('hidden');
        deleteBtn.classList.add('hidden');
      }

      // Handle Synced Library & Device-Stored Offline Songs Playlist
      if (playlistId === 'user_pl_offline_downloads') {
        const mergedTracks = await getMergedDownloadedTracks(true);
        if (currentDetailSeq !== playlistDetailSeq) return;
        cachedMergedDownloadedTracks = mergedTracks;

        const onDeviceCount = mergedTracks.filter(t => t.isOnDevice).length;
        document.getElementById('pl-title').innerText = "Downloaded Songs";
        if (mergedTracks.length === onDeviceCount) {
          document.getElementById('pl-desc').innerText = `${mergedTracks.length} tracks saved on this device (offline)`;
        } else {
          document.getElementById('pl-desc').innerText = `${mergedTracks.length} tracks in synced library (${onDeviceCount} saved on this device)`;
        }

        const coverEl = document.getElementById('pl-cover');
        const firstThumb = (mergedTracks.length > 0 && mergedTracks[0].thumbnail) ? safeUrl(mergedTracks[0].thumbnail) : '';
        if (firstThumb) {
          coverEl.src = firstThumb;
          coverEl.style.display = 'block';
          if (coverEl.nextElementSibling) coverEl.nextElementSibling.style.display = 'none';
        } else {
          coverEl.style.display = 'none';
          if (coverEl.nextElementSibling) coverEl.nextElementSibling.style.display = 'flex';
        }

        if (mergedTracks.length === 0) {
          trackList.innerHTML = '<div class="text-center py-12 text-gray-500 text-xs">No songs in your library yet.<br><span class="text-gray-600 block mt-1">Tap the download button on any song to save it across all your devices.</span></div>';
          return;
        }
        renderDownloadedSongsRows();
        return;
      }

      let data = null;
      let loadFromCache = false;

      if (playlistId.startsWith('pl_local_') || !navigator.onLine) {
        loadFromCache = true;
      } else {
        try {
          const res = await authFetch(`/api/playlist/${playlistId}`);
          if (res.ok) {
            data = await res.json();
            const serverTracks = data.tracks || [];
            const cachedTracks = getPlaylistDetailCache(playlistId) || [];

            // Smart Non-Destructive Merge:
            // Keep all server tracks, and preserve any locally added/pending tracks that haven't yet reached PocketBase
            const mergedTracks = [...serverTracks];
            for (const ct of cachedTracks) {
              if (ct && (ct.id || ct.original_id)) {
                const alreadyPresent = mergedTracks.some(st =>
                  st.id === ct.id ||
                  (st.original_id && st.original_id === ct.id) ||
                  (ct.original_id && st.id === ct.original_id) ||
                  (ct.original_id && st.original_id && st.original_id === ct.original_id) ||
                  (st.title && ct.title && st.title.toLowerCase() === ct.title.toLowerCase() && st.artist && ct.artist && st.artist.toLowerCase() === ct.artist.toLowerCase())
                );
                if (!alreadyPresent) {
                  mergedTracks.push(ct);
                }
              }
            }
            data.tracks = mergedTracks;
            savePlaylistDetailCache(playlistId, mergedTracks);
          } else {
            loadFromCache = true;
          }
        } catch (e) {
          console.warn("Failed to fetch playlist online, falling back to cache:", e);
          loadFromCache = true;
        }
      }

      if (loadFromCache) {
        const localPlaylists = getLocalPlaylists();
        const plMeta = localPlaylists.find(p => p.id === playlistId);
        const cachedTracks = getPlaylistDetailCache(playlistId) || (plMeta && plMeta.tracks) || [];
        data = {
          id: playlistId,
          title: plMeta ? plMeta.title : 'Playlist',
          description: plMeta ? plMeta.description : `${cachedTracks.length} tracks (Offline)`,
          thumbnail: (cachedTracks.length > 0 && cachedTracks[0].thumbnail) ? cachedTracks[0].thumbnail : (plMeta && plMeta.thumbnail) ? plMeta.thumbnail : '',
          tracks: cachedTracks
        };
      }

      document.getElementById('pl-title').innerText = data.title;
      document.getElementById('pl-desc').innerText = data.description || `${data.tracks.length} tracks`;
      const coverEl = document.getElementById('pl-cover');
      if (data.thumbnail) {
        coverEl.src = data.thumbnail;
        coverEl.style.display = 'block';
        if (coverEl.nextElementSibling) coverEl.nextElementSibling.style.display = 'none';
      } else {
        coverEl.style.display = 'none';
        if (coverEl.nextElementSibling) coverEl.nextElementSibling.style.display = 'flex';
      }

      trackList.innerHTML = '';
      if (!data.tracks || data.tracks.length === 0) {
        trackList.innerHTML = '<div class="text-center py-12 text-gray-500 text-xs">This playlist is empty. Add songs to it from Downloaded Songs, Explore or Search!</div>';
        return;
      }

      data.tracks.forEach((t, i) => {
        registerTrack(t);
        const tid = escapeHtml(t.id);
        const isDownloaded = offlineTrackIdSet.has(t.id) || (t.original_id && offlineTrackIdSet.has(t.original_id));
        const isLiked = userLikedTrackIds.has(t.id) || (t.original_id && userLikedTrackIds.has(t.original_id));
        const row = document.createElement('div');
        row.className = "spoti-row";
        row.onclick = () => playTrackFromList(t, data.tracks);

        let actionButtonsHtml = '';
        if (isUserPlaylist) {
          actionButtonsHtml = `
            ${isDownloaded ? '<span class="text-[11px] text-emerald-400 font-medium px-2 inline-flex items-center gap-1"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Offline</span>' : renderDownloadBtnHtml(t)}
            <button data-action="remove-from-playlist" data-playlist-id="${escapeHtml(playlistId)}" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-400 hover:text-red-400 hover:bg-white/10 transition" title="Remove from Playlist">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
            </button>
          `;
        } else {
          actionButtonsHtml = `
            <button data-action="toggle-like" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full hover:bg-white/10 transition ${isLiked ? 'text-rose-500' : 'text-zinc-400 hover:text-rose-400'}" title="Like">
              <svg class="w-4 h-4" ${isLiked ? 'fill="currentColor"' : 'fill="none"'} stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>
            </button>
            ${renderDownloadBtnHtml(t)}
          `;
        }

        row.innerHTML = `
          <span class="text-xs font-mono-time text-zinc-500 w-5 text-right shrink-0">${String(i + 1).padStart(2, '0')}</span>
          <div class="relative w-10 h-10 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
            ${t.thumbnail ? `<img src="${t.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="art">` : ''}
            <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${t.thumbnail ? 'display:none;' : ''}">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
            </div>
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(t.title)}</span>${renderEqIndicatorHtml(t.id, t.title)}</div>
            <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(t.artist || 'Unknown')}</div>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            ${actionButtonsHtml}
            ${renderContextMenuBtnHtml(t)}
          </div>
        `;
        trackList.appendChild(row);
      });
    }

    async function playEntirePlaylist() {
      try {
        if (activePlaylistId === 'user_pl_offline_downloads') {
          const offlineTracks = await getMergedDownloadedTracks(false);
          if (offlineTracks.length > 0) {
            playTrackFromList(offlineTracks[0], offlineTracks, 'playlist', 'Downloaded Songs');
          }
          return;
        }

        let tracks = [];
        if (activePlaylistId && (activePlaylistId.startsWith('pl_local_') || !navigator.onLine)) {
          const cached = getPlaylistDetailCache(activePlaylistId);
          if (cached) tracks = cached;
        }

        if (tracks.length === 0) {
          try {
            const res = await authFetch(`/api/playlist/${activePlaylistId}`);
            if (res.ok) {
              const data = await res.json();
              tracks = data.tracks || [];
            }
          } catch (netErr) {
            tracks = getPlaylistDetailCache(activePlaylistId) || [];
          }
        }

        if (tracks.length > 0) {
          playTrackFromList(tracks[0], tracks, 'playlist', 'Playlist');
        } else {
          showToast("Playlist is empty");
        }
      } catch (e) {
        showToast("Failed to play playlist");
      }
    }

    async function downloadAllPlaylistTracks() {
      const btn = document.getElementById('pl-download-all-btn');
      const defaultDownloadAllHtml = `<svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg><span>Download All</span>`;
      const syncedHtml = (label) => `<svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"/></svg><span>${label}</span>`;
      btn.innerHTML = `<span class="inline-block animate-pulse">Queuing...</span>`;
      try {
        if (activePlaylistId === 'user_pl_offline_downloads') {
          let tracks = [];
          if (navigator.onLine && localStorage.getItem('spoti_token')) {
            try {
              const res = await authFetch('/api/library/tracks');
              if (res.ok) {
                const data = await res.json();
                tracks = data.tracks || [];
              }
            } catch (e) {}
          }
          let count = 0;
          for (const t of tracks) {
            const exists = await SpotiDB.getTrack(t.id);
            if (!exists) {
              await downloadSingleTrack(t.id, t.title, t.artist, t.thumbnail);
              count++;
            }
          }
          if (count === 0) {
            showToast("All library tracks are already saved on this device!");
            btn.innerHTML = syncedHtml('All Synced');
          } else {
            showToast(`Downloaded ${count} tracks to this device!`);
            btn.innerHTML = syncedHtml(`Synced ${count}`);
          }
          setTimeout(() => { btn.innerHTML = defaultDownloadAllHtml; }, 3000);
          return;
        }
        let tracks = [];
        if (activePlaylistId && (activePlaylistId.startsWith('pl_local_') || !navigator.onLine)) {
          tracks = getPlaylistDetailCache(activePlaylistId) || [];
        } else {
          const res = await authFetch(`/api/playlist/${activePlaylistId}`);
          const data = await res.json();
          tracks = data.tracks || [];
        }
        let count = 0;
        for (const t of tracks) {
          const exists = await SpotiDB.getTrack(t.id);
          if (!exists) {
            await downloadSingleTrack(t.id, t.title, t.artist, t.thumbnail);
            count++;
          }
        }
        btn.innerHTML = syncedHtml(`Queued ${count}`);
        showToast(`Queued ${count} tracks for offline download`);
        setTimeout(() => { btn.innerHTML = defaultDownloadAllHtml; }, 3000);
      } catch (e) {
        btn.innerText = 'Failed';
        setTimeout(() => { btn.innerHTML = defaultDownloadAllHtml; }, 3000);
      }
    }

    // -------------------------------------------------------------
    // Library (Device-Stored Offline Songs)
    // -------------------------------------------------------------
    let libraryRenderSeq = 0;
    async function loadLibrary() {
      const container = document.getElementById('library-container');
      if (!container) return;

      const currentSeq = ++libraryRenderSeq;
      container.innerHTML = '<div class="text-center py-10 text-gray-400 text-sm">Loading songs saved on device...</div>';

      try {
        const tracks = await SpotiDB.getTracksMetadata();
        if (currentSeq !== libraryRenderSeq) return;

        const countEl = document.getElementById('offline-songs-count');
        if (countEl) countEl.innerText = tracks.length;

        if (!tracks || tracks.length === 0) {
          container.innerHTML = `
            <div class="text-center py-16 text-gray-500 text-sm">
              No offline songs downloaded yet on this device.<br>
              <span class="text-xs text-gray-600 mt-1 block">Tap ⬇️ on any song to save it directly to your phone for offline playback.</span>
            </div>
          `;
          return;
        }

        const fragment = document.createDocumentFragment();
        tracks.forEach(track => {
          registerTrack(track);
          const tid = escapeHtml(track.id);
          const row = document.createElement('div');
          row.className = "spoti-row";
          row.onclick = () => playTrackFromList(track, tracks);
          row.innerHTML = `
            <div class="relative w-11 h-11 rounded-lg overflow-hidden bg-white/[0.04] shrink-0 flex items-center justify-center">
              ${track.thumbnail ? `<img src="${track.thumbnail}" class="w-full h-full object-cover" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" alt="art">` : ''}
              <div class="w-full h-full bg-white/[0.06] flex items-center justify-center text-zinc-400" style="${track.thumbnail ? 'display:none;' : ''}">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3"/></svg>
              </div>
            </div>
            <div class="min-w-0 flex-1">
              <div class="text-sm font-medium text-white line-clamp-1 flex items-center gap-1.5"><span class="truncate">${escapeHtml(track.title)}</span>${renderEqIndicatorHtml(track.id, track.title)}</div>
              <div class="text-xs text-zinc-400 line-clamp-1 mt-0.5">${escapeHtml(track.artist || 'Unknown')} · <span class="font-mono-time text-zinc-500">${escapeHtml(track.sizeFormatted || 'Offline')}</span></div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              <button data-action="add-to-playlist" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-300 hover:text-white hover:bg-white/10 transition" title="Add to Playlist">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
              </button>
              ${renderContextMenuBtnHtml(track)}
              <button data-action="delete-offline" data-track-id="${tid}" class="touch-target w-11 h-11 flex items-center justify-center rounded-full text-zinc-400 hover:text-red-400 hover:bg-white/10 transition" title="Delete from Device">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
              </button>
            </div>
          `;
          fragment.appendChild(row);
        });

        if (typeof container.replaceChildren === 'function') {
          container.replaceChildren(fragment);
        } else {
          container.innerHTML = '';
          container.appendChild(fragment);
        }
      } catch (e) {
        if (currentSeq !== libraryRenderSeq) return;
        container.innerHTML = '<div class="text-center py-10 text-red-400 text-sm">Failed to load offline songs on device.</div>';
      }
    }

    // -------------------------------------------------------------
    // Audio Playback Engine & Queue
    // -------------------------------------------------------------
    function stopCurrentAudioImmediately() {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch (e) {}
      isPlaying = false;
      isPlaybackBuffering = false;
      updatePlayPauseIcons(false);

      if (currentBlobUrl) {
        try { URL.revokeObjectURL(currentBlobUrl); } catch (e) {}
        currentBlobUrl = null;
      }

      // Snappy UI reset: zero out scrubber and timer immediately
      const slider = document.getElementById('seek-slider');
      if (slider) slider.value = 0;
      const curTime = document.getElementById('current-time');
      if (curTime) curTime.innerText = '0:00';
      const miniBar = document.getElementById('mini-progress-bar');
      if (miniBar) miniBar.style.width = '0%';
      updateTrackRowEqualizers();
    }

    function initShuffledQueue() {
      if (!queue || queue.length === 0) return;
      shuffledQueueIndices = queue.map((_, i) => i);
      for (let i = shuffledQueueIndices.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffledQueueIndices[i], shuffledQueueIndices[j]] = [shuffledQueueIndices[j], shuffledQueueIndices[i]];
      }
      const curPos = shuffledQueueIndices.indexOf(queueIndex);
      if (curPos !== -1) {
        [shuffledQueueIndices[0], shuffledQueueIndices[curPos]] = [shuffledQueueIndices[curPos], shuffledQueueIndices[0]];
        shufflePointer = 0;
      } else {
        shufflePointer = 0;
      }
    }

    function peekNextTrack() {
      if (!queue || queue.length === 0) return null;
      if (queue.length === 1) return repeatMode !== 0 ? queue[0] : null;

      if (repeatMode === 2) {
        return queue[queueIndex] || queue[0];
      }

      if (isShuffle) {
        if (shuffledQueueIndices.length !== queue.length || shufflePointer < 0 || shufflePointer >= shuffledQueueIndices.length) {
          initShuffledQueue();
        }
        const nextPtr = (shufflePointer + 1) % shuffledQueueIndices.length;
        return queue[shuffledQueueIndices[nextPtr]];
      } else {
        const nextIdx = (queueIndex + 1) % queue.length;
        if (nextIdx === 0 && repeatMode === 0) return null;
        return queue[nextIdx];
      }
    }

    async function schedulePreloadNextTrack(delayMs = 3500) {
      if (preloadTimer) {
        clearTimeout(preloadTimer);
        preloadTimer = null;
      }
      if (!navigator.onLine) return;

      preloadTimer = setTimeout(() => {
        preloadNextTrack();
      }, delayMs);
    }

    let isPreloadingInFlight = false;
    let lastPreloadedTrackId = null;

    async function preloadNextTrack() {
      if (isPreloadingInFlight || !navigator.onLine) return;
      const next = peekNextTrack();
      if (!next || !next.id || next.id === lastPreloadedTrackId) return;

      isPreloadingInFlight = true;
      try {
        // 1. If already saved in phone IndexedDB, 0ms local playback is guaranteed
        try {
          const offline = await SpotiDB.getTrack(next.id);
          if (offline && offline.blob) {
            lastPreloadedTrackId = next.id;
            return;
          }
        } catch (e) {}

        // 2. Check if already preloaded and fresh (< 2 hours)
        const cached = preloadedTrackCache[next.id];
        if (cached && cached.url && (Date.now() - cached.timestamp < 2 * 3600 * 1000)) {
          lastPreloadedTrackId = next.id;
          return;
        }

        // Resolve YouTube video ID if needed
        let targetId = next.id;
        if (typeof ensureTrackHasYtId === 'function') {
          targetId = await ensureTrackHasYtId(next);
        }
        if (!targetId) return;

        // Fetch stream URL from server (triggers yt-dlp warm-up in server _STREAM_CACHE)
        const res = await authFetch(`/api/stream/${targetId}`, {}, 20000);
        if (!res.ok) return;
        const data = await res.json();
        if (!data || !data.url) return;

        preloadedTrackCache[next.id] = {
          url: data.url,
          ytId: targetId,
          timestamp: Date.now()
        };
        if (targetId !== next.id) {
          preloadedTrackCache[targetId] = preloadedTrackCache[next.id];
        }

        lastPreloadedTrackId = next.id;

        // Pre-warm browser audio cache
        const pEngine = document.getElementById('spoti-preload-engine');
        if (pEngine) {
          pEngine.src = withAuthTokenForProxyUrl(data.url);
          pEngine.load();
        }
      } catch (err) {
        console.warn("Background preload silent notice:", err);
      } finally {
        isPreloadingInFlight = false;
      }
    }

    async function playTrackFromList(track, trackList = [], source = 'playlist', sourceLabel = '') {
      currentTrack = track;
      currentTrack._source = track._source || (trackList.length <= 1 ? 'single' : source);
      if (sourceLabel) currentTrack._sourceLabel = sourceLabel;

      queue = trackList.map(t => ({
        ...t,
        _source: t._source || (trackList.length <= 1 ? 'single' : source),
        _sourceLabel: t._sourceLabel || sourceLabel
      }));

      // Match track in queue robustly by id, yt_id, or original_id
      queueIndex = queue.findIndex(t => 
        t.id === track.id || 
        (t.yt_id && (t.yt_id === track.id || t.yt_id === track.yt_id)) || 
        (track.yt_id && t.id === track.yt_id)
      );
      if (queueIndex === -1) queueIndex = 0;

      if (isShuffle) {
        initShuffledQueue();
      }

      await loadAndPlayTrack(track);
      if (navigator.onLine) {
        fetchRadioRecommendations(track.id);
      }
    }

    async function loadAndPlayTrack(track) {
      const thisSeq = ++currentTrackLoadSeq;

      // 1. Immediately cut off old audio - zero trailing sound, snappy response
      stopCurrentAudioImmediately();

      // 2. Immediately update UI (title, artist, cover art, MediaSession)
      updateUIForTrack(track);

      // 3. Show buffering spinner in play buttons
      isPlaybackBuffering = true;
      updatePlayPauseIcons(false, true);

      try {
        // Check phone IndexedDB for local audio
        let blob = track.blob;
        if (!blob) {
          try {
            let offline = await SpotiDB.getTrack(track.id);
            if (!offline && track.yt_id && track.yt_id !== track.id) {
              offline = await SpotiDB.getTrack(track.yt_id);
            }
            if (!offline && track.original_id && track.original_id !== track.id) {
              offline = await SpotiDB.getTrack(track.original_id);
            }
            if (offline && offline.blob) {
              blob = offline.blob;
              track.isOnDevice = true;
              if (track.id) offlineTrackIdSet.add(track.id);
              if (offline.id) offlineTrackIdSet.add(offline.id);
              if (offline.original_id) offlineTrackIdSet.add(offline.original_id);
              syncDrawerDownloadState(track);
            }
          } catch (e) {}
        }

        if (thisSeq !== currentTrackLoadSeq) return;

        if (blob) {
          // Instant playback directly from phone memory (0ms)
          currentBlobUrl = URL.createObjectURL(blob);
          audio.src = currentBlobUrl;
        } else if (track.is_local) {
          audio.src = track.url;
        } else {
          // Online stream
          if (!navigator.onLine) {
            showToast('Streaming unavailable while offline. Select a downloaded song.');
            isPlaybackBuffering = false;
            updatePlayPauseIcons(false);
            return;
          }

          // Check if preloaded in memory
          const cached = preloadedTrackCache[track.id] || (track.yt_id ? preloadedTrackCache[track.yt_id] : null);
          let streamUrl = null;

          if (cached && cached.url && (Date.now() - cached.timestamp < 2 * 3600 * 1000)) {
            streamUrl = cached.url;
          } else {
            let targetId = track.id;
            if (typeof ensureTrackHasYtId === 'function') {
              targetId = await ensureTrackHasYtId(track);
              syncDrawerDownloadState(track);
            }
            if (thisSeq !== currentTrackLoadSeq) return;

            const res = await authFetch(`/api/stream/${targetId}`, {}, 20000);
            if (thisSeq !== currentTrackLoadSeq) return;
            if (!res.ok) throw new Error(`Stream returned ${res.status}`);
            const data = await res.json();
            streamUrl = withAuthTokenForProxyUrl(data.url);
          }

          if (thisSeq !== currentTrackLoadSeq) return;
          audio.src = withAuthTokenForProxyUrl(streamUrl);
        }

        audio.play().then(() => {
          if (thisSeq !== currentTrackLoadSeq) return;
          isPlaying = true;
          isPlaybackBuffering = false;
          updatePlayPauseIcons(true);
          schedulePreloadNextTrack(3500);
        }).catch(err => {
          if (thisSeq !== currentTrackLoadSeq) return;
          console.warn("Playback error:", err);
          isPlaying = false;
          isPlaybackBuffering = false;
          updatePlayPauseIcons(false);
        });

      } catch (e) {
        if (thisSeq !== currentTrackLoadSeq) return;
        console.error("Playback load error:", e);
        isPlaying = false;
        isPlaybackBuffering = false;
        updatePlayPauseIcons(false);
      }
    }

    function isTrackDownloaded(track) {
      if (!track) return false;
      return (
        offlineTrackIdSet.has(track.id) ||
        !!(track.original_id && offlineTrackIdSet.has(track.original_id)) ||
        !!(track.yt_id && offlineTrackIdSet.has(track.yt_id)) ||
        !!track.blob ||
        !!track.is_local ||
        !!track.isOnDevice
      );
    }

    function syncDrawerDownloadState(track) {
      const downloaded = isTrackDownloaded(track);
      const dlBtn = document.getElementById('drawer-download-btn');
      const dlBadge = document.getElementById('drawer-downloaded-badge');
      if (dlBtn) dlBtn.classList.toggle('hidden', downloaded);
      if (dlBadge) dlBadge.classList.toggle('hidden', !downloaded);
    }

    function updateUIForTrack(track) {
      document.getElementById('mini-player').classList.remove('hidden');
      document.getElementById('mini-title').innerText = track.title;
      document.getElementById('mini-artist').innerText = track.artist;
      document.getElementById('mini-thumb').src = track.thumbnail;

      document.getElementById('drawer-title').innerText = track.title;
      document.getElementById('drawer-artist').innerText = track.artist;
      document.getElementById('drawer-thumb').src = track.thumbnail;

      // Extract dominant color for subtle atmospheric aura (zero neon spill)
      extractDominantColor(track.thumbnail, (rgbColor, rgbaColor) => {
        const drawer = document.getElementById('now-playing-drawer');
        if (drawer) {
          drawer.style.setProperty('--ambient-glow', rgbaColor);
          drawer.style.background = `radial-gradient(circle at 50% 22%, ${rgbaColor} 0%, rgba(0, 0, 0, 0.98) 72%), #000000`;
        }
        const miniProg = document.getElementById('mini-progress-bar');
        if (miniProg) {
          miniProg.style.backgroundColor = '#ffffff';
        }
      });

      // Reset mini-player progress bar for new track
      const miniBar = document.getElementById('mini-progress-bar');
      if (miniBar) miniBar.style.width = '0%';

      // Dynamic download button / downloaded checkmark in now playing drawer
      syncDrawerDownloadState(track);

      // Apply current playback speed
      if (audio) audio.playbackRate = playbackSpeed;

      // If lyrics view is currently open, load lyrics for newly playing track
      if (isLyricsViewOpen) {
        loadLyricsForTrack(track);
      } else {
        activeLyricsTrackId = null;
      }

      // Update drawer Playing From label
      const srcLabel = document.getElementById('drawer-source-label');
      if (srcLabel) {
        if (track._sourceLabel) {
          srcLabel.innerText = track._sourceLabel;
        } else if (track._source === 'user_queue') {
          srcLabel.innerText = 'Queued Song';
        } else if (track._source === 'radio') {
          srcLabel.innerText = 'Song Radio';
        } else if (track.blob || track.isOnDevice || track.is_local || activePlaylistId === 'user_pl_offline_downloads') {
          srcLabel.innerText = 'Downloaded Library';
        } else if (activePlaylistId) {
          srcLabel.innerText = 'Playlist';
        } else {
          srcLabel.innerText = 'YouTube Music';
        }
      }

      updateTrackRowEqualizers();
      updateMediaSession(track);
      renderDrawerQueue();
    }

    function togglePlayPause() {
      if (!audio.src) return;
      triggerHaptic('medium');
      if (audio.paused) {
        audio.play().then(() => {
          isPlaying = true;
          isPlaybackBuffering = false;
          updatePlayPauseIcons(true);
          updateTrackRowEqualizers();
        }).catch(err => console.warn(err));
      } else {
        audio.pause();
        isPlaying = false;
        isPlaybackBuffering = false;
        updatePlayPauseIcons(false);
        updateTrackRowEqualizers();
      }
    }

    function updatePlayPauseIcons(playing, buffering = false) {
      const miniIcon = document.getElementById('mini-play-icon');
      const drawerIcon = document.getElementById('drawer-play-icon');
      if (!miniIcon || !drawerIcon) return;

      if (buffering) {
        const spinnerSvg = `
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3" fill="none"></circle>
          <path class="opacity-75 animate-spin" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"></path>
        `;
        miniIcon.innerHTML = spinnerSvg;
        drawerIcon.innerHTML = spinnerSvg;
        return;
      }

      if (playing) {
        miniIcon.innerHTML = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
        drawerIcon.innerHTML = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
      } else {
        miniIcon.innerHTML = '<path d="M8 5v14l11-7z"/>';
        drawerIcon.innerHTML = '<path d="M8 5v14l11-7z"/>';
      }
      updateTrackRowEqualizers();
    }

    function playNext() {
      if (queue.length === 0) return;
      triggerHaptic('light');
      const next = peekNextTrack();
      if (!next) {
        stopCurrentAudioImmediately();
        return;
      }

      if (isShuffle) {
        shufflePointer = (shufflePointer + 1) % shuffledQueueIndices.length;
        queueIndex = shuffledQueueIndices[shufflePointer];
      } else {
        queueIndex = (queueIndex + 1) % queue.length;
      }

      loadAndPlayTrack(queue[queueIndex]);
    }

    function playPrev() {
      triggerHaptic('light');
      if (audio.currentTime > 3) {
        audio.currentTime = 0;
        updateMediaSessionPositionState();
        return;
      }
      if (queue.length === 0) return;

      if (isShuffle) {
        shufflePointer = (shufflePointer - 1 + shuffledQueueIndices.length) % shuffledQueueIndices.length;
        queueIndex = shuffledQueueIndices[shufflePointer];
      } else {
        queueIndex = (queueIndex - 1 + queue.length) % queue.length;
      }

      loadAndPlayTrack(queue[queueIndex]);
    }

    function toggleShuffle() {
      isShuffle = !isShuffle;
      const shuffleBtn = document.getElementById('shuffle-btn');
      if (shuffleBtn) shuffleBtn.setAttribute('data-active', isShuffle ? 'true' : 'false');
      if (isShuffle) {
        initShuffledQueue();
      }
      schedulePreloadNextTrack(1000);
    }

    function toggleRepeat() {
      repeatMode = (repeatMode + 1) % 3;
      const btn = document.getElementById('repeat-btn');
      if (btn) {
        btn.setAttribute('data-active', repeatMode > 0 ? 'true' : 'false');
        btn.setAttribute('title', repeatMode === 2 ? 'Repeat One' : repeatMode === 1 ? 'Repeat All' : 'Repeat Off');
      }
      schedulePreloadNextTrack(1000);
    }

    function setupAudioEvents() {
      audio.addEventListener('timeupdate', () => {
        if (!isSeeking && audio.duration) {
          const pct = (audio.currentTime / audio.duration) * 100;
          const slider = document.getElementById('seek-slider');
          if (slider) slider.value = pct;
          const curTime = document.getElementById('current-time');
          if (curTime) curTime.innerText = formatTime(audio.currentTime);
          const totDur = document.getElementById('total-duration');
          if (totDur) totDur.innerText = formatTime(audio.duration);

          const miniBar = document.getElementById('mini-progress-bar');
          if (miniBar) miniBar.style.width = `${pct}%`;

          if (isLyricsViewOpen) {
            updateLyricsTimeSync(audio.currentTime);
          }

          // 30 seconds before song ends, verify next track is preloaded
          if (audio.duration - audio.currentTime <= 30 && audio.currentTime > 10) {
            preloadNextTrack();
          }
        }
      });

      audio.addEventListener('ended', () => {
        if (sleepTimerMode === 'track') {
          audio.pause();
          sleepTimerMode = 0;
          const timerLabel = document.getElementById('sleep-timer-label');
          if (timerLabel) timerLabel.innerText = "Timer";
          const timerBtn = document.getElementById('sleep-timer-btn');
          if (timerBtn) {
            timerBtn.className = "px-3.5 py-1.5 rounded-full bg-white/5 hover:bg-white/10 active:scale-95 text-xs text-gray-300 hover:text-white font-medium flex items-center gap-1.5 transition border border-white/5";
          }
          showToast("End of song reached. Goodnight!");
          return;
        }

        if (repeatMode === 2) {
          audio.currentTime = 0;
          audio.play().catch(e => console.warn(e));
        } else {
          playNext();
        }
      });

      audio.addEventListener('loadedmetadata', () => {
        if (currentTrack) updateMediaSession(currentTrack);
        setupMediaSession();
        updateMediaSessionPositionState();
      });

      audio.addEventListener('playing', () => {
        isPlaying = true;
        isPlaybackBuffering = false;
        updatePlayPauseIcons(true);
        if ('mediaSession' in navigator) {
          navigator.mediaSession.playbackState = 'playing';
        }
        if (currentTrack) updateMediaSession(currentTrack);
        setupMediaSession();
        updateMediaSessionPositionState();
      });

      audio.addEventListener('pause', () => {
        if (!isPlaybackBuffering) {
          isPlaying = false;
          updatePlayPauseIcons(false);
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'paused';
          }
          updateMediaSessionPositionState();
        }
      });

      audio.addEventListener('seeked', () => {
        updateMediaSessionPositionState();
      });

      audio.addEventListener('waiting', () => {
        if (isPlaying) {
          isPlaybackBuffering = true;
          updatePlayPauseIcons(false, true);
        }
      });
    }

    function onSeekInput() {
      isSeeking = true;
      const pct = document.getElementById('seek-slider').value;
      if (audio.duration) {
        document.getElementById('current-time').innerText = formatTime((pct / 100) * audio.duration);
      }
    }

    function onSeekChange() {
      triggerHaptic('light');
      const pct = document.getElementById('seek-slider').value;
      if (audio.duration) {
        audio.currentTime = (pct / 100) * audio.duration;
        updateMediaSessionPositionState();
      }
      isSeeking = false;
    }

    function formatTime(secs) {
      if (isNaN(secs)) return '0:00';
      const m = Math.floor(secs / 60);
      const s = Math.floor(secs % 60);
      return `${m}:${s < 10 ? '0' : ''}${s}`;
    }

    async function fetchRadioRecommendations(videoId) {
      if (!navigator.onLine || !videoId) return;

      // Resolve YouTube video ID if an external ID was provided
      let targetId = videoId;
      if (targetId.startsWith('ext_')) {
        if (currentTrack && currentTrack.yt_id) {
          targetId = currentTrack.yt_id;
        } else {
          return;
        }
      }

      try {
        const res = await authFetch(`/api/radio/${targetId}`, {}, 15000);
        if (!res.ok) return;
        const data = await res.json();
        if (data.tracks && data.tracks.length > 0) {
          const existingIds = new Set(queue.map(t => t.id));
          if (currentTrack) existingIds.add(currentTrack.id);

          const newTracks = data.tracks
            .filter(t => !existingIds.has(t.id))
            .map(t => ({ ...t, _source: 'radio' }));

          // Keep all tracks up to queueIndex, plus any user-queued tracks and playlist tracks
          const preserved = queue.filter((t, idx) => 
            idx <= queueIndex || t._source === 'user_queue' || t._source === 'playlist'
          );

          queue = preserved.concat(newTracks);
          if (isShuffle) initShuffledQueue();
          schedulePreloadNextTrack(1500);
          renderDrawerQueue();
        }
      } catch (e) {
        console.error('Radio error:', e);
      }
    }

    function renderDrawerQueue() {
      const container = document.getElementById('drawer-queue-container');
      const countEl = document.getElementById('queue-count');
      if (!container) return;

      const upcoming = (queueIndex >= 0 && queueIndex < queue.length)
        ? queue.slice(queueIndex + 1)
        : [];

      if (countEl) {
        countEl.innerText = upcoming.length > 0 ? `${upcoming.length} upcoming` : '';
      }

      container.innerHTML = '';

      if (upcoming.length === 0 && !currentTrack) {
        container.innerHTML = `
          <div class="py-6 text-center text-gray-500 text-xs">
            No upcoming songs. Use <b>Play Next</b> or <b>Add to Queue</b> to queue up more!
          </div>
        `;
        return;
      }

      // Next in Line track (the immediate next song scheduled to play)
      const nextTrack = peekNextTrack();

      // Categorize upcoming tracks
      const userQueued = [];
      const playlistUpcoming = [];
      const radioUpcoming = [];

      upcoming.forEach((t, i) => {
        const realIdx = queueIndex + 1 + i;
        const itemWithIdx = { ...t, _realIdx: realIdx };
        if (t._source === 'user_queue') {
          userQueued.push(itemWithIdx);
        } else if (t._source === 'radio') {
          radioUpcoming.push(itemWithIdx);
        } else {
          playlistUpcoming.push(itemWithIdx);
        }
      });

      const fragment = document.createDocumentFragment();

      // -------------------------------------------------------------
      // Section 1: Prominent "Next in Line" Card
      // -------------------------------------------------------------
      if (nextTrack) {
        const nextCard = document.createElement('div');
        nextCard.className = "mb-2 p-2.5 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-between gap-3 group";

        let badgeText = "Next in Line";
        if (nextTrack._source === 'user_queue') {
          badgeText = "Queued";
        } else if (nextTrack._source === 'radio') {
          badgeText = "Radio";
        } else if (activePlaylistId === 'user_pl_offline_downloads' || nextTrack.isOnDevice || nextTrack.blob) {
          badgeText = "On Device";
        }

        nextCard.innerHTML = `
          <div class="flex items-center gap-3 min-w-0 flex-1 cursor-pointer" onclick="playNext()">
            <div class="relative w-11 h-11 rounded-lg overflow-hidden bg-white/[0.04] shrink-0">
              <img src="${nextTrack.thumbnail || FALLBACK_THUMB_SVG}" class="w-full h-full object-cover" alt="art" onerror="this.src=FALLBACK_THUMB_SVG">
            </div>
            <div class="min-w-0 flex-1">
              <div class="text-[10px] font-mono-time uppercase tracking-wider text-zinc-400 mb-0.5">${badgeText}</div>
              <div class="text-sm font-medium text-white line-clamp-1">${escapeHtml(nextTrack.title)}</div>
              <div class="text-xs text-zinc-400 line-clamp-1">${escapeHtml(nextTrack.artist)}</div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0 pl-2">
            <span class="text-zinc-500 font-mono-time text-[11px]">${nextTrack.duration || ''}</span>
            <button onclick="playNext()" class="touch-target w-11 h-11 flex items-center justify-center text-zinc-300 hover:text-white rounded-full hover:bg-white/10 transition" title="Skip to this song">
              <svg class="w-4 h-4 fill-current" viewBox="0 0 24 24"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>
            </button>
          </div>
        `;
        fragment.appendChild(nextCard);
      }

      // Helper to render an item row
      function createTrackRow(item) {
        const row = document.createElement('div');
        row.className = "spoti-row text-xs group";
        row.onclick = () => {
          queueIndex = item._realIdx;
          loadAndPlayTrack(item);
        };
        row.innerHTML = `
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <img src="${item.thumbnail || FALLBACK_THUMB_SVG}" class="w-9 h-9 rounded-lg object-cover bg-white/[0.04] shrink-0" alt="art" onerror="this.src=FALLBACK_THUMB_SVG">
            <div class="min-w-0 flex-1">
              <div class="font-medium text-white line-clamp-1 flex items-center gap-1.5">
                <span class="truncate">${escapeHtml(item.title)}</span>
                ${renderEqIndicatorHtml(item.id, item.title)}
              </div>
              <div class="text-[11px] text-zinc-400 line-clamp-1">${escapeHtml(item.artist)}</div>
            </div>
          </div>
          <div class="flex items-center gap-2 pl-2">
            <span class="text-zinc-500 font-mono-time text-[10px]">${item.duration || ''}</span>
            <button data-action="remove-from-queue" data-queue-idx="${item._realIdx}" class="touch-target w-9 h-9 flex items-center justify-center text-zinc-500 hover:text-red-400 rounded-full hover:bg-white/10 transition" title="Remove from queue">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          </div>
        `;
        return row;
      }

      // Helper to render a radio recommendation item row
      function createRadioItemRow(item) {
        registerTrack(item);
        const row = document.createElement('div');
        row.className = "spoti-row text-xs group";
        row.onclick = () => {
          queueIndex = item._realIdx;
          loadAndPlayTrack(item);
        };
        row.innerHTML = `
          <div class="flex items-center gap-2.5 min-w-0 flex-1">
            <img src="${item.thumbnail || FALLBACK_THUMB_SVG}" class="w-9 h-9 rounded-lg object-cover bg-white/[0.04] shrink-0" alt="art" onerror="this.src=FALLBACK_THUMB_SVG">
            <div class="min-w-0 flex-1">
              <div class="font-medium text-white line-clamp-1 flex items-center gap-1.5">
                <span class="truncate">${escapeHtml(item.title)}</span>
              </div>
              <div class="text-[11px] text-zinc-400 line-clamp-1">${escapeHtml(item.artist)}</div>
            </div>
          </div>
          <div class="flex items-center gap-1 pl-2">
            <span class="text-zinc-500 font-mono-time text-[10px] mr-1">${item.duration || ''}</span>
            <button data-action="play-next" data-track-id="${escapeHtml(item.id)}" class="touch-target h-9 px-2 text-zinc-300 hover:text-white rounded-full hover:bg-white/10 transition flex items-center gap-1 text-[11px] font-medium" title="Play next">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
            </button>
          </div>
        `;
        return row;
      }

      // -------------------------------------------------------------
      // Section 2: User Queued Songs (if any)
      // -------------------------------------------------------------
      const restOfUserQueued = userQueued.filter(t => !nextTrack || t.id !== nextTrack.id);
      if (restOfUserQueued.length > 0) {
        const userHeader = document.createElement('div');
        userHeader.className = "text-[11px] font-medium text-zinc-400 uppercase tracking-wider mt-3 mb-1.5 flex items-center justify-between";
        userHeader.innerHTML = `<span>Queue (${restOfUserQueued.length})</span>`;
        fragment.appendChild(userHeader);

        restOfUserQueued.forEach(item => {
          fragment.appendChild(createTrackRow(item));
        });
      }

      // -------------------------------------------------------------
      // Section 3: Remaining from Active Playlist / Library (if more than 1)
      // -------------------------------------------------------------
      const restOfPlaylist = playlistUpcoming.filter(t => !nextTrack || t.id !== nextTrack.id);
      if (restOfPlaylist.length > 0) {
        const plHeader = document.createElement('div');
        plHeader.className = "text-[11px] font-medium text-zinc-400 uppercase tracking-wider mt-3 mb-1.5 flex items-center justify-between";
        const plLabel = (activePlaylistId === 'user_pl_offline_downloads') ? 'Downloaded Songs' : 'Playlist';
        plHeader.innerHTML = `<span>Upcoming in ${plLabel} (${restOfPlaylist.length})</span>`;
        fragment.appendChild(plHeader);

        restOfPlaylist.slice(0, 15).forEach(item => {
          fragment.appendChild(createTrackRow(item));
        });
      }

      // -------------------------------------------------------------
      // Section 4: Radio & Similar Songs (Continuous Recommendations)
      // -------------------------------------------------------------
      const restOfRadio = radioUpcoming.filter(t => !nextTrack || t.id !== nextTrack.id);
      if (restOfRadio.length > 0) {
        const radioHeader = document.createElement('div');
        radioHeader.className = "text-[11px] font-medium text-zinc-400 uppercase tracking-wider mt-4 mb-2 flex items-center justify-between";
        radioHeader.innerHTML = `
          <span>Similar Tracks</span>
          <span class="text-[10px] text-zinc-500 font-mono-time font-normal">Autoplay</span>
        `;
        fragment.appendChild(radioHeader);

        restOfRadio.slice(0, 25).forEach(item => {
          fragment.appendChild(createRadioItemRow(item));
        });
      } else if (!navigator.onLine) {
        const offNote = document.createElement('div');
        offNote.className = "py-4 text-center text-zinc-500 text-[11px]";
        offNote.innerHTML = `<span>Offline: playing tracks saved on this device.</span>`;
        fragment.appendChild(offNote);
      }

      container.appendChild(fragment);
    }

    function setupMediaSession() {
      if (!('mediaSession' in navigator)) return;
      const safeSetHandler = (action, handler) => {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch (e) {}
      };

      // Explicitly clear 10s seek handlers so iOS Lock Screen shows Previous/Next track buttons
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);

      safeSetHandler('play', () => {
        if (audio && audio.src) audio.play().catch(() => {});
      });
      safeSetHandler('pause', () => {
        if (audio) audio.pause();
      });
      safeSetHandler('previoustrack', () => { playPrev(); });
      safeSetHandler('nexttrack', () => { playNext(); });
      safeSetHandler('seekto', (details) => {
        if (details && typeof details.seekTime === 'number' && Number.isFinite(audio.duration) && audio.duration > 0) {
          audio.currentTime = Math.max(0, Math.min(details.seekTime, audio.duration));
          updateMediaSessionPositionState();
        }
      });
    }

    function updateMediaSessionPositionState() {
      if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
      if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
      try {
        navigator.mediaSession.setPositionState({
          duration: audio.duration,
          playbackRate: audio.playbackRate || 1.0,
          position: Math.max(0, Math.min(audio.currentTime || 0, audio.duration))
        });
      } catch (e) {}
    }

    function updateMediaSession(track) {
      if (!track || !('mediaSession' in navigator)) return;
      let artSrc = track.thumbnail || '/static/icon.png';
      if (artSrc.startsWith('/')) {
        artSrc = `${window.location.origin}${artSrc}`;
      }
      const artType = (artSrc.includes('image/png') || artSrc.endsWith('.png')) ? 'image/png' : 'image/jpeg';
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: track.title || 'Unknown Title',
          artist: track.artist || 'Spoti',
          album: track.album || 'Private Music',
          artwork: [
            { src: artSrc, sizes: '96x96', type: artType },
            { src: artSrc, sizes: '128x128', type: artType },
            { src: artSrc, sizes: '256x256', type: artType },
            { src: artSrc, sizes: '512x512', type: artType }
          ]
        });
      } catch (e) {}
    }

    function downloadCurrentTrack() {
      if (!currentTrack) return;
      downloadSingleTrack(currentTrack.id, currentTrack.title, currentTrack.artist, currentTrack.thumbnail);
    }

    const activeDownloads = new Set();

    async function downloadSingleTrack(id, title, artist, thumbnail = '', originalId = null) {
      if (!originalId && id && (id.startsWith('ext_') || id.length !== 11)) {
        originalId = id;
      }

      // 1. Check if already in device IndexedDB
      const existing = await SpotiDB.getTrack(id) || (originalId ? await SpotiDB.getTrack(originalId) : null);
      if (existing) {
        updateDownloadProgressUI(id, 100, 'completed', originalId);
        return;
      }

      if (activeDownloads.has(id) || (originalId && activeDownloads.has(originalId))) {
        return; // Already in-flight
      }

      if (!navigator.onLine) {
        showToast('Download unavailable while offline.');
        updateDownloadProgressUI(id, 0, 'error', originalId);
        return;
      }

      // If ID is external (e.g. ext_...), resolve to YouTube ID first
      if (id && (id.startsWith('ext_') || id.length !== 11)) {
        try {
          const resolvedId = await ensureTrackHasYtId({ id, title, artist });
          if (resolvedId && resolvedId.length === 11) {
            const prevId = id;
            id = resolvedId;
            document.querySelectorAll(`[data-dl-btn="${prevId}"]`).forEach(el => {
              el.setAttribute('data-dl-btn', resolvedId);
              el.setAttribute('data-dl-orig', prevId);
            });
          }
        } catch (e) {
          console.warn("Could not resolve external track ID:", e);
        }
      }

      activeDownloads.add(id);
      if (originalId) activeDownloads.add(originalId);

      // Show initial circular progress ring immediately on UI
      updateDownloadProgressUI(id, 5, 'downloading', originalId);

      try {
        // Convert thumbnail image to base64 data URI in parallel with streaming transfer
        const thumbPromise = convertImageUrlToBase64(thumbnail || (currentTrack && currentTrack.id === id ? currentTrack.thumbnail : ''));

        // Fast streaming proxy: pipes Google CDN audio directly to client
        const response = await authFetch(`/api/download/stream/${id}`, {}, 120000);
        if (!response.ok) {
          throw new Error(`Server returned ${response.status}: ${response.statusText}`);
        }

        const contentLength = response.headers.get('content-length');
        const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;
        let receivedBytes = 0;

        const reader = response.body.getReader();
        const chunks = [];

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          receivedBytes += value.length;
          if (totalBytes > 0) {
            const pct = Math.min(95, Math.max(10, Math.round((receivedBytes / totalBytes) * 90)));
            updateDownloadProgressUI(id, pct, 'downloading', originalId);
          } else {
            updateDownloadProgressUI(id, 50, 'downloading', originalId);
          }
        }

        updateDownloadProgressUI(id, 96, 'downloading', originalId);

        const contentType = response.headers.get('content-type') || 'audio/mp4';
        const blob = new Blob(chunks, { type: contentType });
        const finalThumb = await thumbPromise;

        // Save to phone IndexedDB
        const trackRecord = {
          id: id,
          original_id: originalId || id,
          title: title || (currentTrack && currentTrack.id === id ? currentTrack.title : id),
          artist: artist || (currentTrack && currentTrack.id === id ? currentTrack.artist : 'Unknown Artist'),
          duration: (currentTrack && currentTrack.id === id ? currentTrack.duration : '--:--'),
          thumbnail: finalThumb || (currentTrack && currentTrack.id === id ? currentTrack.thumbnail : ''),
          album: (currentTrack && currentTrack.id === id ? currentTrack.album : ''),
          blob: blob,
          sizeFormatted: (blob.size / (1024 * 1024)).toFixed(1) + ' MB'
        };
        await SpotiDB.saveTrack(trackRecord);
        await refreshOfflineTrackIds();
        if (originalId) {
          offlineTrackIdSet.add(originalId);
        }

        // Ensure we send a clean HTTP thumbnail URL to PocketBase, not the local Base64 data URI
        const serverThumbnail = (thumbnail && !thumbnail.startsWith('data:') && thumbnail.length < 4000)
          ? thumbnail
          : ((currentTrack && currentTrack.id === id && currentTrack.thumbnail && !currentTrack.thumbnail.startsWith('data:') && currentTrack.thumbnail.length < 4000)
            ? currentTrack.thumbnail
            : '');

        // Sync track to central PocketBase library
        syncSingleTrackToLibrary({
          id: id,
          title: trackRecord.title,
          artist: trackRecord.artist,
          duration: trackRecord.duration,
          thumbnail: serverThumbnail,
          album: trackRecord.album,
          source: 'download'
        });

        // Morph ring into completed green checkmark
        updateDownloadProgressUI(id, 100, 'completed', originalId);

        // If currently playing in drawer, swap download button to downloaded checkmark immediately
        if (currentTrack && (currentTrack.id === id || currentTrack.id === originalId || currentTrack.original_id === originalId)) {
          syncDrawerDownloadState(currentTrack);
        }

        // Refresh libraries and playlists in background
        if (typeof loadLibrary === 'function') loadLibrary();
        if (typeof loadUserPlaylists === 'function') loadUserPlaylists();

        // NO AUTO-NAVIGATION: Keep user on current tab (Explore, Search, etc.)
        // If user is currently looking at a playlist view, re-render it so "On Phone" / "On Device" badges update immediately
        if (activeTab === 'playlist' && activePlaylistId) {
          openPlaylist(activePlaylistId, true);
        }
      } catch (e) {
        console.error("Download error:", e);
        updateDownloadProgressUI(id, 0, 'error', originalId);
        showToast(`Download error: ${e.message || 'Failed'}`);
      } finally {
        activeDownloads.delete(id);
        if (originalId) activeDownloads.delete(originalId);
      }
    }

    async function deleteOfflineTrack(id, title) {
      if (confirm(`Remove "${title}" from your saved library?`)) {
        await SpotiDB.deleteTrack(id);
        if (navigator.onLine && localStorage.getItem('spoti_token')) {
          try {
            await authFetch(`/api/library/tracks/${id}`, { method: 'DELETE' });
          } catch (e) {}
        }
        await refreshOfflineTrackIds();
        showToast(`Removed "${title}" from library`);
        if (currentTrack && (currentTrack.id === id || currentTrack.original_id === id)) {
          syncDrawerDownloadState(currentTrack);
        }
        if (activeTab === 'playlist' && activePlaylistId === 'user_pl_offline_downloads') {
          openPlaylist('user_pl_offline_downloads', true);
        }
        loadLibrary();
        loadUserPlaylists();
      }
    }
    const deleteLibraryTrack = deleteOfflineTrack;

    function openNowPlayingDrawer() {
      const drawer = document.getElementById('now-playing-drawer');
      if (drawer) {
        drawer.style.transform = '';
        drawer.classList.remove('translate-y-full');
      }
      renderDrawerQueue();
    }

    function closeNowPlayingDrawer() {
      const drawer = document.getElementById('now-playing-drawer');
      if (drawer) {
        drawer.style.transform = '';
        drawer.classList.add('translate-y-full');
      }
    }

    function openQrModal() {
      document.getElementById('qr-modal').classList.remove('hidden');
    }

    function closeQrModal() {
      document.getElementById('qr-modal').classList.add('hidden');
    }

// Expose handlers to window for HTML onclick attributes and dynamic DOM event handlers
if (typeof window !== 'undefined') {
  Object.assign(window, {
    clearUpcomingQueue,
    closeAddToPlaylistModal,
    closeAuthModal,
    closeCreatePlaylistModal,
    closeGenreDrawer,
    closeNowPlayingDrawer,
    closeQrModal,
    closeSleepTimerModal,
    closeTrackContextMenu,
    confirmQuickDownload,
    cyclePlaybackSpeed,
    deleteCurrentCustomPlaylist,
    downloadAllPlaylistTracks,
    executeCtxAddToQueue,
    executeCtxDownloadPlaylist,
    executeCtxPlayNext,
    executeCtxShare,
    executeCtxToggleLike,
    expandBillboard,
    expandTrending,
    handleAuthBackdrop,
    handleLogout,
    handleSearchKeydown,
    loadTrending,
    onSearchInput,
    onSeekChange,
    onSeekInput,
    openAuthModal,
    openChangePasswordModal,
    closeChangePasswordModal,
    submitChangePassword,
    openStorageModal,
    closeStorageModal,
    clearCoverCache,
    removeNonPlaylistDownloads,
    setDownloadsFilter,
    onDownloadsSearchInput,
    onDownloadsSortChange,
    openCreatePlaylistModal,
    openNowPlayingDrawer,
    openQrModal,
    openSleepTimerModal,
    playEntirePlaylist,
    playNext,
    playPrev,
    promptDownloadTrack,
    promptDownloadCurrentTrack,
    openCurrentTrackContextMenu,
    goBackFromPlaylist,
    resetViewportScroll,
    setSearchFilter,
    setSleepTimer,
    submitAuth,
    submitCreatePlaylist,
    switchLibrarySubtab,
    switchTab,
    toggleLikeCurrentTrack,
    toggleLyricsView,
    togglePlayPause,
    toggleRepeat,
    toggleShuffle,
    toggleUserDropdown,
    openPlaylist,
    openTrackContextMenu,
    seekToLyric,
    registerTrack,
    getTrackFromRegistry,
    escapeTrackObj,
    SpotiDB
  });
}
