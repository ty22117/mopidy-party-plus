'use strict';

// VERSION MARKER: NETJammer — diagnostics logging
var NJ_FRONTEND_VERSION = '1.14.0-NETJAMMER (redesign)';
console.log("[NETJammer] Frontend version: " + NJ_FRONTEND_VERSION);

// ===== Client-side diagnostics logger =====
// Buffers client events/errors and ships them to the backend (/netjammer/clientlog)
// where they merge with server logs. Grab everything later via /netjammer/logs.
// Kept standalone (plain fetch, on window) so global error hooks and Angular's
// $exceptionHandler can use it without depending on the controller being up.
(function () {
  var pending = [];
  var MAX_PENDING = 1000;
  function log(level, msg) {
    try {
      pending.push({ ts: Date.now() / 1000, level: level, msg: String(msg) });
      if (pending.length > MAX_PENDING) pending.shift();
    } catch (e) { /* ignore */ }
  }
  function flush() {
    if (!pending.length) return Promise.resolve();
    var batch = pending.splice(0, pending.length);
    try {
      return fetch('/netjammer/clientlog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
        keepalive: true
      }).catch(function () { /* ignore network errors */ });
    } catch (e) { return Promise.resolve(); }
  }
  window.NJLog = { log: log, flush: flush };

  setInterval(flush, 4000);
  window.addEventListener('beforeunload', function () {
    try {
      if (pending.length && navigator.sendBeacon) {
        navigator.sendBeacon('/netjammer/clientlog',
          new Blob([JSON.stringify(pending.splice(0))], { type: 'application/json' }));
      }
    } catch (e) { /* ignore */ }
  });
  window.addEventListener('error', function (ev) {
    var m = ev.message || '';
    // Mopidy.js reconnect churn on load ("WebSocket is closed/still connecting")
    // is transient and self-heals; don't spam the diagnostics log with it.
    if (m.indexOf('WebSocket is') !== -1) {
      return;
    }
    log('ERROR', 'window.onerror: ' + m +
      (ev.filename ? (' @ ' + ev.filename + ':' + ev.lineno) : ''));
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev && ev.reason;
    log('ERROR', 'unhandledrejection: ' + (r && r.message ? r.message : r));
  });
  log('INFO', 'client logger init; frontend=' + NJ_FRONTEND_VERSION + '; ua=' + navigator.userAgent);
})();

// TODO : add a mopidy service designed for angular, to avoid ugly $scope.$apply()...
angular.module('partyApp', [])
  .config(['$provide', function ($provide) {
    // Route AngularJS exceptions into the diagnostics log too.
    $provide.decorator('$exceptionHandler', ['$delegate', function ($delegate) {
      return function (exception, cause) {
        try {
          window.NJLog && window.NJLog.log('ERROR', 'angular: ' +
            (exception && exception.message ? exception.message : exception) +
            (cause ? (' | ' + cause) : ''));
        } catch (e) { /* ignore */ }
        $delegate(exception, cause);
      };
    }]);
  }])
  .controller('MainController', function ($scope, $http, $timeout, $interval) {

    // Shorthand into the diagnostics logger (defined at file scope, on window).
    var njlog = (window.NJLog && window.NJLog.log) ? window.NJLog.log : function () {};

    // Scope variables
    $scope.message = [];
    $scope.tracks = [];
    $scope.tracksToLookup = [];
    $scope.maxTracksToLookup = 50; // Will be overwritten later by module config
    $scope.loading = true;
    $scope.maxSongLengthMS = 0; //0 No limit. May be overwritten by module config
    $scope.searching = false;
    $scope.searchingSources = [];
    $scope.ready = false;
    $scope.playlistUrl = '';
    $scope.currentState = {
      paused: false,
      state: 'stopped',
      length: 0,
      position: 0,
      volume: 30,
      track: {
        length: 0,
        name: 'Nothing playing, add some songs to get the party going!'
      }
    };
    $scope.sources_blacklist = ['cd', 'file']; // Will be overwritten later by module config
    $scope.sources_priority = ['local'];       // Will be overwritten later by module config
    $scope.prioritized_sources = [];
    $scope.isSliderDragging = false;
    $scope.suppressSeek = false;  // true while we set the position programmatically, so the slider's ng-change doesn't issue a bogus seek
    $scope.queue = [];            // upcoming/current tracks in the tracklist
    $scope.showQueue = false;     // queue drawer open/closed
    $scope.showSearch = false;    // search drawer open/closed
    $scope.showHistory = false;   // history drawer open/closed
    $scope.isSortingQueue = false; // true while dragging a queue item (pauses queue refresh so it isn't clobbered mid-drag)
    $scope.albumArt = null;       // image URL for the currently-playing track
    $scope.historyCount = 0;      // how many previously-played tracks the server has (for the back button)
    $scope.history = [];          // previously-played tracks, most-recent-first (for the history view)
    $scope.radioOn = false;       // radio mode (auto-queue similar songs) — party-wide
    $scope.radioAvailable = false; // whether the server has a radio source (YouTube Music or Last.fm)
    $scope.radioBlock = {};       // uri -> true for songs on the Radio Blocklist (never seeded from)
    $scope.radioAdded = {};       // uri -> true for songs radio queued itself (vs user-added)
    $scope.radioSeeds = {};       // uri -> true for songs currently seeding radio (highlighted in History)
    $scope.radioPins = [];        // station seeds: [{kind: track|artist|genre, value, label}]
    $scope.radioLiked = {};       // uri -> true for thumbed-up radio picks
    $scope.radioBannedArtists = []; // artists thumbed down this session (kept off radio)
    $scope.stationInput = { kind: 'artist', text: '' }; // the "steer radio" form
    $scope.showStation = false;   // station panel expanded
    $scope.radioActionSeq = 0;    // bumped on every local radio/block toggle so stale in-flight polls can't revert it

    // Four themes (Listening Room, Daylight, Neon Club, Arcade), each remembered
    // per browser. The <head> applies the saved one before first paint; art.js
    // owns the theme list, the per-theme artwork and the album-art tint.
    var NJArt = window.NJArt;
    $scope.themes = NJArt.themes;
    $scope.theme = NJArt.read();
    $scope.setTheme = function (id) {
      $scope.theme = NJArt.setTheme(id);
      njlog('INFO', 'action: theme -> ' + $scope.theme);
    };
    // Draw the theme's art once the DOM is up (the <head> only set the attribute).
    $timeout(function () { NJArt.setTheme($scope.theme); });

    // The right-hand card shows one of: the queue, radio, history, settings, or
    // search results. Only one at a time keeps the first screen calm.
    $scope.panel = 'queue';
    $scope.lastQuery = '';
    $scope.showPlaylist = false;  // "paste a playlist link" field revealed
    $scope.showPanel = function (name) {
      $scope.panel = name;
      if (name === 'queue') $scope.refreshQueue();
      if (name === 'history') $scope.refreshHistory();
      if (name === 'radio') $scope.refreshRadioState();
    };
    $scope.submitSearch = function () {
      $scope.lastQuery = ($scope.searchField || '').trim();
      $scope.panel = 'results';
      $scope.search();
    };
    $scope.browseLibrary = function () {
      $scope.searchField = '';
      $scope.submitSearch();
    };
    // Phone dock: jump straight to the search field or the list card.
    $scope.focusSearch = function () {
      var el = document.getElementById('search-input');
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      try { el.focus({ preventScroll: true }); } catch (e) { el.focus(); }
    };
    $scope.goToList = function (name) {
      $scope.showPanel(name);
      $timeout(function () {
        var el = document.getElementById('panel');
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    };
    $scope.openSettings = function () {
      $scope.showPanel('settings');
      $timeout(function () {
        var el = document.getElementById('panel');
        if (el && el.scrollIntoView && window.innerWidth < 900) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    };

    // Face mark: art/face.png when the host has supplied one, else the drawn SVG.
    $scope.faceSrc = NJArt.faceSrc();
    NJArt.onFace(function (src) { $scope.$evalAsync(function () { $scope.faceSrc = src; }); });

    // Queue rows that just arrived (added by anyone) get a short highlight.
    var knownTlids = null, freshTlids = {};
    $scope.$watch('queue', function (q) {
      if (!$scope.ready && !(q || []).length) return; // the empty list before the first load
      var now = {}, added = false;
      (q || []).forEach(function (item) {
        now[item.tlid] = true;
        if (knownTlids && !knownTlids[item.tlid]) { freshTlids[item.tlid] = true; added = true; }
      });
      knownTlids = now;
      if (added) {
        $timeout(function () { freshTlids = {}; }, 2600);
      }
    });
    $scope.isFresh = function (item) { return !!freshTlids[item.tlid]; };

    // Gentle motion and the album-art tint follow the shared playback state.
    $scope.$watch('currentState.state', function (s) { NJArt.setPlaying(s === 'playing'); });
    $scope.$watch('albumArt', function (url) { NJArt.tint(url); });

    // Volume nudges (keyboard- and touch-friendly alongside the slider).
    $scope.volumeStep = function (delta) {
      var v = Math.max(0, Math.min(100, Math.round((Number($scope.currentState.volume) || 0) + delta)));
      $scope.currentState.volume = v;
      $scope.setVolume();
    };

    // Clearing the whole queue asks once: the first tap arms it for a few seconds.
    $scope.confirmClear = false;
    var clearTimer = null;
    $scope.askClearQueue = function () {
      if ($scope.confirmClear) {
        $scope.confirmClear = false;
        if (clearTimer) $timeout.cancel(clearTimer);
        $scope.clearQueue();
        return;
      }
      $scope.confirmClear = true;
      clearTimer = $timeout(function () { $scope.confirmClear = false; }, 4000);
    };

    // Keyboard: "/" jumps to search, Space plays/pauses (outside text fields).
    document.addEventListener('keydown', function (e) {
      var t = e.target, tag = (t && t.tagName) || '';
      var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable);
      if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '/') {
        var s = document.getElementById('search-input');
        if (s) { e.preventDefault(); s.focus(); }
      } else if ((e.key === ' ' || e.code === 'Space') && tag !== 'BUTTON' && tag !== 'A') {
        if (!$scope.ready || !$scope.currentState.length) return;
        e.preventDefault();
        $scope.$apply(function () { $scope.togglePause(); });
      }
    });

    $scope.trackArtists = function (track) {
      return ((track && track.artists) || []).map(function (a) { return a.name; }).join(' & ');
    };
    $scope.isPlaying = function () { return $scope.currentState.state === 'playing'; };
    $scope.progressPct = function () {
      var len = $scope.currentState.track && $scope.currentState.track.length;
      if (!len) return 0;
      return Math.max(0, Math.min(100, ($scope.currentState.position || 0) / len * 100));
    };
    $scope.blockedHistory = function () {
      return $scope.history.filter(function (h) { return $scope.isBlocked(h.uri); })
        .filter(function (h, i, arr) { return arr.findIndex(function (x) { return x.uri === h.uri; }) === i; });
    };
    $scope.blockedCount = function () { return Object.keys($scope.radioBlock).length; };

    // Auto-dismiss status messages (shown as a toast) a few seconds after they appear.
    var messageTimer = null;
    $scope.$watch('message', function (msg) {
      if (messageTimer) {
        $timeout.cancel(messageTimer);
        messageTimer = null;
      }
      if (msg && msg.length) {
        messageTimer = $timeout(function () { $scope.message = []; }, 6000);
      }
    });

    // Poll the backend for playback/download errors (e.g. a YouTube video that
    // can't be downloaded) and surface them as a toast. The backend has no
    // websocket event for this, so it captures the relevant log lines instead.
    var lastErrorId = null; // null until the first poll establishes a baseline
    $scope.pollErrors = function () {
      var since = (lastErrorId === null) ? '' : lastErrorId;
      $http.get('/netjammer/errors', { params: { since: since } }).then(function (resp) {
        var d = resp.data || {};
        if (lastErrorId === null) {
          // First poll: remember where we are, don't replay pre-existing errors.
          lastErrorId = d.latest || 0;
          return;
        }
        lastErrorId = d.latest || lastErrorId;
        var errs = d.errors || [];
        if (errs.length) {
          showPlaybackError(errs[errs.length - 1]); // most recent
        }
      }, function () { /* ignore transient poll failures */ });
    };
    $interval($scope.pollErrors, 3000);

    function showPlaybackError(e) {
      var reason = e.reason || 'A track could not be played.';
      njlog('ERROR', 'playback error toast: ' + (e.uri || '') + ' — ' + reason);
      if (e.uri && $scope.ready && mopidy.library) {
        // Resolve the track name so the toast is friendly.
        mopidy.library.lookup({ uris: [e.uri] }).then(function (res) {
          var arr = res && res[e.uri];
          var name = (arr && arr.length && arr[0]) ? arr[0].name : null;
          $scope.$apply(function () {
            $scope.message = ['error', name
              ? ('Couldn’t play “' + name + '” — ' + reason)
              : reason];
          });
        }, function () {
          $scope.$apply(function () { $scope.message = ['error', reason]; });
        });
      } else {
        $scope.message = ['error', reason];
      }
    }

    // (The old client-side playback watchdog was removed: with consume off Mopidy
    // auto-advances past failed tracks, and recovery/end-of-queue handling now
    // lives server-side in the NetjammerFrontend actor -- so there's no client
    // timer that could fight it or loop the queue.)

    // Get the max tracks to lookup at once from the 'max_results' config value in mopidy.conf
    $http.get('/netjammer/config?key=max_results').then(function success (response) {
      if (response.status == 200) {
        $scope.maxTracksToLookup = response.data;
      }
    }, null);

    // Get the max song length 'max_song_duration' config value in mopidy.conf (minutes)
    $http.get('/netjammer/config?key=max_song_duration').then(function success (response) {
      if (response.status == 200) {
        $scope.maxSongLengthMS = response.data * 60000;
      }
    }, null);

    // Get the source priority list
    $http.get('/netjammer/config?key=source_prio').then(function success (response) {
      if (response.status == 200 && typeof response.data === 'string') {
        $scope.sources_priority = [...response.data.matchAll(/\w+/g)].map(x => x[0]);
      }
    }, null);
    // Get the source blacklist
    $http.get('/netjammer/config?key=source_blacklist').then(function success (response) {
      if (response.status == 200 && typeof response.data === 'string') {
        $scope.sources_blacklist = [...response.data.matchAll(/\w+/g)].map(x => x[0]);
      }
    }, null);

    var mopidy = new Mopidy({
      'callingConvention': 'by-position-or-by-name'
    });

    // Auto-update stale tabs. On every (re)connect -- including the reconnect
    // that follows a Mopidy restart after a deploy -- ask the server which
    // version it's running. If this page's cached JS is older, reload so the
    // whole party converges onto the new version (stops old clients from e.g.
    // looping the queue). Guarded via sessionStorage so a persistent mismatch
    // can't turn into a reload loop.
    function njCoreVersion(v) {
      var m = /(\d+\.\d+\.\d+)/.exec(String(v || ''));
      return m ? m[1] : String(v || '');
    }
    function checkVersionAndMaybeReload() {
      $http.get('/netjammer/version').then(function (resp) {
        var server = resp && resp.data && resp.data.version;
        if (!server) return;
        var mine = njCoreVersion(NJ_FRONTEND_VERSION);
        var theirs = njCoreVersion(server);
        if (mine === theirs) return;
        var already = null;
        try { already = sessionStorage.getItem('njReloadedFor'); } catch (e) {}
        if (already === theirs) return;  // already tried reloading for this version
        try { sessionStorage.setItem('njReloadedFor', theirs); } catch (e) {}
        njlog('INFO', 'client: outdated (' + mine + ' vs server ' + theirs + '); reloading');
        location.reload();
      }, function () { /* offline / server busy -- try again next connect */ });
    }

    mopidy.on('state:online', function () {
      checkVersionAndMaybeReload();
      mopidy.playback
        .getCurrentTrack()
        .then(function (track) {
          if (track) {
            $scope.currentState.track = track;
            $scope.fetchAlbumArt(track);
          }
          return mopidy.playback.getState();
        })
        .then(function (state) {
          $scope.currentState.state = state;
          $scope.currentState.paused = (state === 'paused');
          return mopidy.tracklist.getLength();
        })
        .then(function (length) {
          $scope.currentState.length = length;
          return mopidy.playback.getTimePosition();
        })
        .then(function (position) {
          if (position !== undefined && position !== null) {
            $scope.currentState.position = position;
          }
          return mopidy.mixer.getVolume();
        })
        .then(function (volume) {
          if (volume !== undefined && volume !== null) {
            $scope.currentState.volume = volume;
          }
        })
        .done(function () {
          $scope.ready = true;
          $scope.loading = false;
          $scope.searching = false;
          // The first digest renders the slider at the real position while its max
          // is briefly still 100ms; suppress the resulting clamp/ng-change so we
          // don't seek (which restarted the song on load).
          $scope.suppressSeek = true;
          $scope.$apply();
          setTimeout(function () {
            $scope.suppressSeek = false;
          }, 0);
          $scope.search();
          $scope.refreshQueue();
          $scope.refreshHistory();
          $scope.refreshRadioState();
          njlog('INFO', 'client: ready (state=' + $scope.currentState.state +
            ', tracklist=' + $scope.currentState.length +
            ', volume=' + $scope.currentState.volume + ')');
        });

      /* Initialize available sources */
      mopidy.library.browse({ "uri": null }).done(
        function (uri_results){
          $scope.sources = uri_results.map(source => source.uri.split(":")[0]);
          $scope.prioritized_sources = getPrioritizedSources($scope.sources, $scope.sources_priority, $scope.sources_blacklist)
        }
      );

    });

    mopidy.on('event:playbackStateChanged', function (event) {
      njlog('INFO', 'client: state ' + event.old_state + ' -> ' + event.new_state);
      $scope.currentState.state = event.new_state;
      $scope.currentState.paused = (event.new_state === 'paused');
      $scope.$apply();
    });

    // Keep the volume in sync across everyone's screens. Mopidy broadcasts this
    // whenever anyone (any connected client) changes the volume, so we just apply
    // it. Setting the value programmatically doesn't re-trigger setVolume (the
    // value is always within range, so the slider fires no ng-change), so there's
    // no feedback loop.
    mopidy.on('event:volumeChanged', function (event) {
      if (event && event.volume !== undefined && event.volume !== null) {
        $scope.currentState.volume = event.volume;
        $scope.$apply();
      }
    });

    mopidy.on('event:trackPlaybackStarted', function (event) {
      njlog('INFO', 'client: track started ' + (event.tl_track.track.uri || '?'));
      $scope.currentState.track = event.tl_track.track;
      $scope.currentState.position = 0;
      $scope.$apply();
      $scope.fetchAlbumArt(event.tl_track.track);
      $scope.refreshQueue();
      $scope.refreshHistory();
      $scope.refreshRadioState();
    });

    mopidy.on('event:trackPlaybackEnded', function () {
      // History is recorded server-side now (shared + survives refresh); just
      // refresh our count so the back button state is current.
      $scope.refreshHistory();
    });

    mopidy.on('event:tracklistChanged', function () {
      mopidy.tracklist.getLength().done(function (length) {
        $scope.currentState.length = length;
        if (length === 0) {
          // Nothing queued or playing -- clear the "now playing" display so we
          // don't show stale album art with dead controls.
          $scope.currentState.track = {
            length: 0,
            name: 'Nothing playing, add some songs to get the party going!'
          };
          $scope.currentState.position = 0;
          $scope.albumArt = null;
        }
        $scope.$apply();
      });
      $scope.refreshQueue();
      $scope.refreshHistory();
      $scope.refreshRadioState();
    });

    // Shared radio state (toggle, blocklist, queue colouring, seed highlight) is
    // party-wide. A WebSocket nudges every screen to re-pull it the instant it
    // changes; a fast poll is the fallback if the socket can't connect (e.g. a
    // proxy that won't upgrade it). The poll skips itself while the socket is up.
    $scope.eventSocketUp = false; // true while the live socket is connected
    function connectEventSocket() {
      var proto = (window.location.protocol === 'https:') ? 'wss:' : 'ws:';
      var url = proto + '//' + window.location.host + '/netjammer/events';
      var ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        setTimeout(connectEventSocket, 3000);
        return;
      }
      ws.onopen = function () { $scope.eventSocketUp = true; };
      ws.onmessage = function () {
        // Any message means "something changed" -- re-pull the shared state and
        // the queue (a block may have pruned it).
        $scope.refreshRadioState();
        $scope.refreshQueue();
      };
      ws.onclose = function () { $scope.eventSocketUp = false; setTimeout(connectEventSocket, 3000); };
      ws.onerror = function () { $scope.eventSocketUp = false; try { ws.close(); } catch (e) {} };
    }
    connectEventSocket();

    // Fast fallback poll: runs only while the socket is NOT connected, so buttons
    // and colours stay near-realtime even when the proxy won't upgrade the socket,
    // with no redundant traffic when the socket is doing its job.
    $interval(function () {
      if ($scope.eventSocketUp) return;
      $scope.refreshRadioState();
    }, 1000);

    $scope.printDuration = function (track) {
      if (!track.length)
        return '';

      var _sum = parseInt(track.length / 1000);
      var _min = parseInt(_sum / 60);
      var _sec = _sum % 60;

      return '(' + _min + ':' + (_sec < 10 ? '0' + _sec : _sec) + ')';
    };

    $scope.printTime = function (ms) {
      if (!ms)
        return '0:00';

      var _sum = parseInt(ms / 1000);
      var _min = parseInt(_sum / 60);
      var _sec = _sum % 60;

      return _min + ':' + (_sec < 10 ? '0' + _sec : _sec);
    };

    $scope.search = function () {
      $scope.message = [];
      $scope.tracks = [];
      $scope.tracksToLookup = [];
      $scope.searchingSources = [];

      if (!$scope.searchField) {
        $scope.browse();
      } else {
        $scope.searchSourcesInOrder();
      }
    };

    $scope.browse = function () {
        mopidy.library.browse({
          'uri': 'local:directory'  //TODO: depend on source_prio
        }).done($scope.handleBrowseResult);
        return;
    }

    $scope.handleBrowseResult = function (res) {
      $scope.loading = false;
      $scope.searching = false;
      $scope.tracks = [];
      $scope.tracksToLookup = [];

      for (var i = 0; i < res.length; i++) {
        if (res[i].type == 'directory' && res[i].uri == 'local:directory?type=track') {
          mopidy.library.browse({
            'uri': res[i].uri
          }).done($scope.handleBrowseResult);
        } else if (res[i].type == 'track') {
          $scope.tracksToLookup.push(res[i].uri);
        }
      }

      if ($scope.tracksToLookup) {
        $scope.lookupOnePageOfTracks();
      }
    }

    $scope.lookupOnePageOfTracks = function () {
      mopidy.library.lookup({ 'uris': $scope.tracksToLookup.splice(0, $scope.maxTracksToLookup) }).done(function (tracklistResult) {
        Object.values(tracklistResult).map(function (singleTrackResult) { return singleTrackResult[0]; }).forEach($scope.addTrackResult);
      });
    };

    $scope.searchSourcesInOrder = function () {
      $scope.searchingSources = angular.copy($scope.prioritized_sources);
      $scope.searching = true;

      for (const src of $scope.prioritized_sources) {
        $scope.searchSources([src]);
      }
    }

    $scope.searchSources = function ($sourceList) {
      if($sourceList.length > 0) {
        mopidy.library.search({
          'query': {
            'any': [$scope.searchField]
          },
          'uris': $sourceList.map(source => source + ':')
        }).done($scope.handleSearchResult);
      }
    }

    $scope.handleSearchResult = function (res) {
      var _index = 0;
      var _found = true;
      const index = $scope.searchingSources.indexOf(getSource(res));
      if (index !== -1) {
        $scope.searchingSources.splice(index, 1);
      }
      for (var i = 0; i < res.length; i++) {
        if (res[i].tracks) {
          for (var j = 0; j < res[i].tracks.length; j++) {
            if (res[i].tracks[j]) {
              if ($scope.maxSongLengthMS <= 0 || res[i].tracks[j].length <= $scope.maxSongLengthMS) {
                $scope.addTrackResult(res[i].tracks[j]);
                _index++;
                if (_index >= $scope.maxTracksToLookup) {
                  break;
                }
              }
            }
          }
        }
        if (_index >= $scope.maxTracksToLookup) {
          break;
        }
      }
      if ($scope.searchingSources.length < 1) {
        $scope.searching = false;
      }
      $scope.$apply();
    };

    $scope.addTrackResult = function (track) {
      if (!track || !track.uri) {
        return;
      }
      // De-duplicate: search across multiple sources (or YouTube's own result
      // buckets) can return the same track more than once. Showing it twice led
      // to it being queued twice, so keep only the first occurrence.
      for (var j = 0; j < $scope.tracks.length; j++) {
        if ($scope.tracks[j].uri === track.uri) {
          return;
        }
      }
      $scope.tracks.push(track);
      // Grey out the row only if this track is still UPCOMING in the queue, so a
      // second tap can't queue the same pending song twice. Because consume is
      // off, already-played songs stay in the tracklist BEHIND the playhead --
      // those must stay re-queueable (even days into the session). So we compare
      // against the current playback position using the same "position > idx"
      // rule refreshQueue uses, instead of plain tracklist membership (which kept
      // played songs disabled forever).
      mopidy.tracklist.getTlTracks().then(function (tlTracks) {
        upNextIndex().then(function (idx) {
          var upcoming = (tlTracks || []).some(function (tl, i) {
            return tl.track && tl.track.uri === track.uri && i > idx;
          });
          if (upcoming) {
            for (var i = 0; i < $scope.tracks.length; i++) {
              if ($scope.tracks[i].uri === track.uri)
                $scope.tracks[i].disabled = true;
            }
          }
          $scope.$evalAsync();
        });
      });
    };

    $scope.addTrack = function (track) {
      // Guard against double taps: once an add is in flight the row is disabled,
      // so a second tap (common while a slow YouTube add resolves) is ignored.
      if (track.disabled) {
        return;
      }
      track.disabled = true;
      njlog('INFO', 'action: add ' + track.uri);

      $http.post('/netjammer/add', track.uri).then(
        function success(response) {
          $scope.message = ['success', 'Queued: ' + track.name];
        },
        function error(response) {
          njlog('ERROR', 'add failed (' + response.status + '): ' + track.uri + ' — ' + response.data);
          track.disabled = false; // let them try again
          if (response.status === 409) {
            $scope.message = ['error', '' + response.data];
          } else {
            $scope.message = ['error', 'Code ' + response.status + ' - ' + response.data];
          }
        }
      );
    };

    // Paste-a-link: any YouTube / YouTube Music song or playlist link.
    $scope.linkBusy = false;
    $scope.addPlaylist = function () {
      if (!$scope.playlistUrl || $scope.linkBusy) {
        return;
      }
      $scope.linkBusy = true;
      $scope.message = ['success', 'Adding link...'];
      njlog('INFO', 'action: add link ' + $scope.playlistUrl);

      $http.post('/netjammer/playlist', JSON.stringify({ url: $scope.playlistUrl }), {
        headers: {'Content-Type': 'application/json'},
        timeout: 90000
      }).then(
        function success(response) {
          var d = response.data || {};
          if (d.success) {
            $scope.message = ['success', d.message || 'Added'];
            $scope.playlistUrl = '';
            $scope.refreshQueue();
          } else {
            $scope.message = ['error', d.error || 'Could not add that link'];
          }
        },
        function error(response) {
          var d = response && response.data;
          var msg = (d && d.error) ? d.error
                  : (response && response.status > 0) ? 'Could not add that link (error ' + response.status + ')'
                  : 'The server took too long, try again';
          $scope.message = ['error', msg];
        }
      ).finally(function () {
        $scope.linkBusy = false;
      });
    };

    $scope.nextTrack = function () {
      // Instant host skip: advance the tracklist immediately (no voting).
      njlog('INFO', 'action: skip');
      mopidy.playback.next().then(function () {
        $scope.$apply(function () {
          $scope.message = ['success', 'Skipped to next track'];
        });
      }, function (err) {
        $scope.$apply(function () {
          $scope.message = ['error', 'Unable to skip: ' + err];
        });
      });
    };

    // Fetch the current tracklist (current + upcoming songs). With consume mode
    // enabled, played tracks are removed, so the tracklist is effectively the queue.
    // Tracklist index "Up next" starts after. Asked from the server because when
    // the queue runs out Mopidy's own index() is null, which would make every
    // already-played song look upcoming again.
    function upNextIndex() {
      return $http.get('/netjammer/queue_pos', { cache: false }).then(
        function (r) { return (r.data && typeof r.data.index === 'number') ? r.data.index : -1; },
        function () {
          return mopidy.tracklist.index().then(function (i) {
            return (i === null || i === undefined) ? -1 : i;
          });
        });
    }

    $scope.refreshQueue = function () {
      if (!mopidy.tracklist || $scope.isSortingQueue) {
        // Don't rebuild the list from the server while the user is dragging an item.
        return;
      }
      mopidy.tracklist.getTlTracks().then(function (tlTracks) {
        upNextIndex().then(function (idx) {
          // Only show upcoming songs. The currently-playing song (and anything the
          // consume mode has already removed) is not part of the queue. When you
          // back up, the previous song is re-inserted ahead of it, so it reappears.
          $scope.$evalAsync(function () {
            $scope.queue = (tlTracks || [])
              .map(function (tl, i) {
                return { track: tl.track, tlid: tl.tlid, position: i };
              })
              .filter(function (item) {
                return item.position > idx;
              });
          });
        });
      });
    };

    $scope.toggleQueue = function () {
      $scope.showQueue = !$scope.showQueue;
      if ($scope.showQueue) {
        $scope.showSearch = false; // only one drawer open at a time
        $scope.showHistory = false;
        $scope.refreshQueue();
      }
    };

    $scope.toggleSearch = function () {
      $scope.showSearch = !$scope.showSearch;
      if ($scope.showSearch) {
        $scope.showQueue = false; // only one drawer open at a time
        $scope.showHistory = false;
      }
    };

    $scope.toggleHistory = function () {
      $scope.showHistory = !$scope.showHistory;
      if ($scope.showHistory) {
        $scope.showQueue = false; // only one drawer open at a time
        $scope.showSearch = false;
        $scope.refreshHistory();
      }
    };

    $scope.closeDrawers = function () {
      $scope.showQueue = false;
      $scope.showSearch = false;
      $scope.showHistory = false;
    };

    // Look up album art for a track via Mopidy's library.getImages and pick the
    // largest available image. Falls back to no art (the UI shows a placeholder).
    $scope.fetchAlbumArt = function (track) {
      $scope.albumArt = null;
      if (!track || !track.uri) {
        return;
      }
      var uri = track.uri;
      mopidy.library.getImages({ uris: [uri] }).then(function (result) {
        var images = result && result[uri];
        var best = null;
        if (images && images.length) {
          best = images[0];
          for (var i = 1; i < images.length; i++) {
            var a = (images[i].width || 0) * (images[i].height || 0);
            var b = (best.width || 0) * (best.height || 0);
            if (a > b) {
              best = images[i];
            }
          }
        }
        $scope.$apply(function () {
          $scope.albumArt = best ? best.uri : null;
        });
      });
    };

    // Remove a single upcoming track from the queue.
    $scope.removeFromQueue = function (item) {
      if (!item || item.tlid === undefined || item.tlid === null) {
        return;
      }
      njlog('INFO', 'action: remove from queue tlid=' + item.tlid);
      mopidy.tracklist.remove([{ tlid: [item.tlid] }]).then(function () {
        $scope.refreshQueue();
      });
    };

    // Clear the whole queue (all upcoming tracks). The currently-playing song is
    // not part of the queue, so it keeps playing.
    $scope.clearQueue = function () {
      var tlids = $scope.queue.map(function (item) { return item.tlid; });
      if (!tlids.length) {
        return;
      }
      njlog('INFO', 'action: clear queue (' + tlids.length + ' tracks)');
      mopidy.tracklist.remove([{ tlid: tlids }]).then(function () {
        $scope.message = ['success', 'Cleared the queue'];
        $scope.$apply();
        $scope.refreshQueue();
      });
    };

    // Move an upcoming track one slot earlier/later. Mopidy's move takes a slice
    // [start, end) and a destination index; moving a single track at position p up
    // means slice [p, p+1) -> p-1, and down means -> p+1.
    $scope.moveUp = function (item) {
      var p = item.position;
      mopidy.tracklist.move([p, p + 1, p - 1]).then(function () {
        $scope.refreshQueue();
      });
    };

    $scope.moveDown = function (item) {
      var p = item.position;
      mopidy.tracklist.move([p, p + 1, p + 1]).then(function () {
        $scope.refreshQueue();
      });
    };

    // Called by the drag-and-drop directive when a queue item is dropped. The
    // directive has already reordered $scope.queue live, so queue[to] is the
    // dragged item and its .position still holds its original tracklist index.
    // Commit the reorder to Mopidy with a single tracklist.move.
    $scope.onQueueSorted = function (from, to) {
      if (from === to) {
        $scope.refreshQueue();
        return;
      }
      var item = $scope.queue[to];
      if (!item) {
        $scope.refreshQueue();
        return;
      }
      var origTlPos = item.position;         // dragged item's tracklist index before the move
      var newTlPos = origTlPos - from + to;  // queue block is contiguous, so shift by the same delta
      mopidy.tracklist.move([origTlPos, origTlPos + 1, newTlPos]).then(function () {
        $scope.refreshQueue();
      });
    };

    // Fetch how many previously-played tracks the server is holding, so the back
    // button knows whether there's anything to go back to. Server-side history is
    // shared and survives page refreshes / new clients joining.
    $scope.refreshHistory = function () {
      $http.get('/netjammer/history').then(function (resp) {
        $scope.historyCount = (resp.data && resp.data.count) || 0;
        $scope.history = (resp.data && resp.data.entries) || [];
      }, function () { /* ignore */ });
    };

    $scope.isBlocked = function (uri) {
      return !!(uri && $scope.radioBlock[uri]);
    };
    $scope.isRadioAdded = function (uri) {
      return !!(uri && $scope.radioAdded[uri]);
    };
    $scope.isRadioSeed = function (uri) {
      return !!(uri && $scope.radioSeeds[uri]);
    };

    // One shared-state fetch that drives the radio toggle, block buttons, queue
    // colouring (user- vs radio-added) and the History seed highlight.
    function urisToSet(list) {
      var map = {};
      (list || []).forEach(function (u) { if (u) map[u] = true; });
      return map;
    }
    $scope.refreshRadioState = function () {
      var seq = $scope.radioActionSeq; // snapshot: if a local toggle happens while
                                       // this GET is in flight, don't let the stale
                                       // response clobber the user-toggled fields.
      $http.get('/netjammer/radio_state').then(function (resp) {
        var d = resp.data || {};
        if (seq === $scope.radioActionSeq) {
          if (typeof d.on === 'boolean') $scope.radioOn = d.on;
          $scope.radioBlock = urisToSet(d.blocklist);
          $scope.radioPins = d.pins || [];
          $scope.radioLiked = urisToSet(d.liked);
        }
        // Not user-toggled -- always safe to refresh.
        if (typeof d.available === 'boolean') $scope.radioAvailable = d.available;
        $scope.radioAdded = urisToSet(d.added);
        $scope.radioSeeds = urisToSet(d.seeds);
        $scope.radioBannedArtists = d.banned_artists || [];
      }, function () { /* ignore transient poll failures */ });
    };

    $scope.isLiked = function (uri) {
      return !!(uri && $scope.radioLiked[uri]);
    };
    $scope.isPinned = function (uri) {
      return !!uri && $scope.radioPins.some(function (p) { return p.kind === 'track' && p.value === uri; });
    };
    function firstArtist(item) {
      var a = item && item.artists;
      return (a && a.length && a[0].name) || '';
    }
    function postStation(body, okMsg) {
      $scope.radioActionSeq++;
      return $http.post('/netjammer/radio_seed', JSON.stringify(body)).then(function (resp) {
        var d = resp.data || {};
        $scope.radioPins = d.pins || [];
        if (typeof d.on === 'boolean') $scope.radioOn = d.on;
        $scope.radioActionSeq++;
        if (okMsg) $scope.message = ['success', okMsg];
        $scope.refreshQueue();
      }, function (resp) {
        var d = (resp && resp.data) || {};
        njlog('ERROR', 'radio station change failed (' + resp.status + ')');
        $scope.message = ['error', d.error || 'Could not change the radio station'];
      });
    }

    // "Radio from this song": pin a song as a station seed. Pinned seeds steer
    // radio exclusively until removed (works for now playing, queue and history items).
    $scope.pinSong = function (item) {
      if (!item || !item.uri) return;
      if ($scope.isPinned(item.uri)) {
        $scope.removePin({ kind: 'track', value: item.uri, label: item.name });
        return;
      }
      njlog('INFO', 'action: radio pin song ' + item.uri);
      postStation({ action: 'add', kind: 'track', value: item.uri, label: item.name, artist: firstArtist(item) },
        'Radio is now playing songs like ' + item.name);
    };

    // Steer by artist or genre from the station panel.
    $scope.addStationSeed = function () {
      var text = ($scope.stationInput.text || '').trim();
      if (!text) return;
      var kind = $scope.stationInput.kind === 'genre' ? 'genre' : 'artist';
      njlog('INFO', 'action: radio pin ' + kind + ' ' + text);
      postStation({ action: 'add', kind: kind, value: text, label: text },
        'Radio station: ' + (kind === 'artist' ? 'artists like ' : '') + text).then(function () {
        $scope.stationInput.text = '';
      });
    };

    $scope.removePin = function (pin) {
      njlog('INFO', 'action: radio unpin ' + pin.kind + ' ' + pin.value);
      postStation({ action: 'remove', kind: pin.kind, value: pin.value },
        'Removed from station: ' + (pin.label || pin.value));
    };

    $scope.clearStation = function () {
      njlog('INFO', 'action: radio clear station');
      postStation({ action: 'clear' }, 'Station cleared — radio follows what people request');
    };

    // Thumbs on radio picks: up = more like this (becomes a seed); down = drop it
    // and keep that artist out of radio for the rest of the session.
    $scope.radioVote = function (item, vote) {
      if (!item || !item.uri) return;
      if (vote === 'up' && $scope.isLiked(item.uri)) vote = 'none'; // toggle off
      njlog('INFO', 'action: radio vote ' + vote + ' ' + item.uri);
      $scope.radioActionSeq++;
      if (vote === 'up') $scope.radioLiked[item.uri] = true;
      else delete $scope.radioLiked[item.uri];
      if (vote === 'down') $scope.radioBlock[item.uri] = true;
      $http.post('/netjammer/radio_feedback', JSON.stringify({
        uri: item.uri, name: item.name, artist: firstArtist(item), vote: vote
      })).then(function (resp) {
        var d = resp.data || {};
        if (vote === 'up') {
          $scope.message = ['success', 'Radio will play more like ' + item.name];
        } else if (vote === 'down') {
          $scope.message = ['success', 'Got it — no more ' + (d.artist || 'of that') + ' on radio' +
            (d.removed ? ' (removed ' + d.removed + ' queued)' : '')];
          $scope.refreshQueue();
        }
        $scope.refreshRadioState();
      }, function (resp) {
        njlog('ERROR', 'radio vote failed (' + resp.status + '): ' + item.uri);
        $scope.message = ['error', 'Could not send radio feedback'];
        $scope.refreshRadioState();
      });
    };

    // Add/remove a song from the Radio Blocklist. Blocking also prunes the
    // not-yet-played tracks radio previously spawned from it, so refresh the
    // queue afterwards. `item` needs {uri, name}.
    $scope.toggleRadioBlock = function (item) {
      if (!item || !item.uri) {
        return;
      }
      var turnOn = !$scope.radioBlock[item.uri];
      njlog('INFO', 'action: radio ' + (turnOn ? 'block' : 'unblock') + ' ' + item.uri);
      // Optimistic: apply the block/unblock immediately and invalidate in-flight polls.
      if (turnOn) $scope.radioBlock[item.uri] = true;
      else delete $scope.radioBlock[item.uri];
      $scope.radioActionSeq++;
      $http.post('/netjammer/radio_block', JSON.stringify({ uri: item.uri, name: item.name, on: turnOn })).then(
        function success(response) {
          var removed = (response.data && response.data.removed) || 0;
          if (turnOn) {
            $scope.message = ['success', 'Blocked from radio: ' + item.name +
              (removed ? ' (removed ' + removed + ' similar queued)' : '')];
            $scope.refreshQueue();
          } else {
            $scope.message = ['success', 'Un-blocked: ' + item.name];
          }
        },
        function error(response) {
          njlog('ERROR', 'radio block failed (' + response.status + '): ' + item.uri);
          // Revert the optimistic change.
          if (turnOn) delete $scope.radioBlock[item.uri];
          else $scope.radioBlock[item.uri] = true;
          $scope.radioActionSeq++;
          $scope.message = ['error', 'Code ' + response.status + ' - ' + response.data];
        }
      );
    };

    // Queue a previously-played track again from the History view. Reuses the
    // same /add endpoint as search results (played songs are re-queueable).
    $scope.requeueFromHistory = function (item) {
      if (!item || !item.uri) {
        return;
      }
      njlog('INFO', 'action: requeue ' + item.uri);
      $http.post('/netjammer/add', item.uri).then(
        function success() {
          $scope.message = ['success', 'Queued: ' + item.name];
          $scope.refreshQueue();
        },
        function error(response) {
          njlog('ERROR', 'requeue failed (' + response.status + '): ' + item.uri + ' — ' + response.data);
          if (response.status === 409) {
            $scope.message = ['error', '' + response.data];
          } else {
            $scope.message = ['error', 'Code ' + response.status + ' - ' + response.data];
          }
        }
      );
    };

    $scope.toggleRadio = function () {
      var want = !$scope.radioOn;
      njlog('INFO', 'action: radio -> ' + (want ? 'on' : 'off'));
      // Optimistic: flip immediately and invalidate any in-flight state poll.
      $scope.radioOn = want;
      $scope.radioActionSeq++;
      $http.post('/netjammer/radio', JSON.stringify({ on: want }), {
        headers: { 'Content-Type': 'application/json' }
      }).then(function (resp) {
        var d = resp.data || {};
        $scope.radioOn = !!d.on;         // apply server truth
        $scope.radioAvailable = !!d.available;
        $scope.radioActionSeq++;         // re-invalidate polls started mid-request
        if (want) {
          $scope.message = ['success', 'Radio on — similar songs will keep the party going'];
        } else {
          $scope.message = ['success', 'Radio off'];
        }
      }, function (resp) {
        var d = (resp && resp.data) || {};
        $scope.radioOn = !want;          // revert the optimistic flip
        $scope.radioAvailable = !!d.available;
        $scope.radioActionSeq++;
        $scope.message = ['error', d.error || 'Could not toggle radio'];
      });
    };

    // Flush pending client logs to the server, then download the merged
    // server+client diagnostics log so the user can hand it over for debugging.
    $scope.downloadLogs = function () {
      njlog('INFO', 'action: download diagnostics log');
      var trigger = function () {
        var a = document.createElement('a');
        a.href = 'logs?download=1'; // relative to /netjammer/
        a.download = 'netjammer-logs.txt';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      };
      var p = (window.NJLog && window.NJLog.flush) ? window.NJLog.flush() : null;
      if (p && p.then) { p.then(trigger, trigger); } else { $timeout(trigger, 300); }
    };

    // "Last song": if we're past the first few seconds of the current song, restart
    // it; otherwise go to the previous track. With consume off the previous track is
    // still in the tracklist, so this just moves the pointer back (no re-insertion,
    // no duplicates) -- and it's the real server tracklist, so it's shared.
    $scope.RESTART_THRESHOLD_MS = 3000;
    $scope.playLastSong = function () {
      if ($scope.currentState.length > 0 && $scope.currentState.position > $scope.RESTART_THRESHOLD_MS) {
        njlog('INFO', 'action: back -> restart current');
        $scope.currentState.position = 0;
        $scope.seekTrack();
        $scope.message = ['success', 'Restarted current song'];
        return;
      }
      njlog('INFO', 'action: back -> previous');
      mopidy.tracklist.index().then(function (idx) {
        if (idx === null || idx === undefined || idx <= 0) {
          $scope.$apply(function () {
            $scope.message = ['error', 'Already at the first song'];
          });
          return;
        }
        mopidy.tracklist.getTlTracks().then(function (tls) {
          var prev = tls && tls[idx - 1];
          if (prev) {
            mopidy.playback.play({ tlid: prev.tlid });
          }
        });
      });
    };

    $scope.getTrackSource = function (track) {
      var sourceAsText = 'unknown';
      if (track.uri) {
        sourceAsText = track.uri.split(':', '1')[0];
      }

      return sourceAsText;
    };

    $scope.getFontAwesomeIcon = function (source) {
      var sources_with_fa_icon = ['bandcamp', 'mixcloud', 'pandora', 'soundcloud', 'spotify', 'youtube', 'tidal'];
      var css_class = 'fa fa-music';

      if (source == 'local') {
        css_class = 'fa fa-folder';
      } else if (sources_with_fa_icon.includes(source)) {
        css_class = 'fa-brands fa-' + source;
      }

      return css_class;
    };

    $scope.togglePause = function () {
      // Handle all three states: playing -> pause, paused -> resume, stopped -> play.
      // (Previously "stopped" fell through to pause() and did nothing, so a queued
      // song that had stopped couldn't be started from the button.)
      njlog('INFO', 'action: play/pause (state=' + $scope.currentState.state + ')');
      if ($scope.currentState.state === 'playing') {
        mopidy.playback.pause().done();
      } else if ($scope.currentState.state === 'paused') {
        mopidy.playback.resume().done();
      } else {
        // Stopped: start the first song in Up next. A bare play() would restart
        // the tracklist from its head, i.e. replay songs that already played.
        var next = $scope.queue && $scope.queue[0];
        if (next) {
          mopidy.playback.play({ tlid: next.tlid }).done();
        } else {
          $scope.message = ['error', 'The queue is empty. Add a song first'];
        }
      }
    };

    $scope.seekTrack = function () {
      // The range slider's ng-change also fires when WE update currentState.position
      // (initial load and the 200ms poll). On load the slider's max is briefly 100ms
      // until the track length is known, so AngularJS clamps the value and fires a
      // change that seeked to ~0 -- restarting the song on every page load. Ignore
      // those programmatic changes; only real user drags should seek.
      if ($scope.suppressSeek) {
        return;
      }
      // Prevent position updates (the poll) from fighting the seek while it's in flight.
      $scope.isSliderDragging = true;
      // Mopidy's seek RPC takes a "time_position" argument (in ms), NOT "value".
      // Using the wrong name made every seek a silent no-op, so the slider could
      // display the position but never actually move playback.
      mopidy.playback.seek({time_position: Math.floor($scope.currentState.position)}).done(function() {
        // Re-enable position updates after seek completes
        setTimeout(function() {
          $scope.isSliderDragging = false;
        }, 300);
      });
    };

    // Update currentState.position without letting the slider's ng-change treat it
    // as a user seek. Clears the flag on the next tick, after the digest (and any
    // resulting clamp/ng-change) has run.
    function setPositionSilently(position) {
      $scope.suppressSeek = true;
      $scope.currentState.position = position;
      setTimeout(function () {
        $scope.suppressSeek = false;
      }, 0);
    }

    $scope.setVolume = function () {
      mopidy.mixer.setVolume({volume: Math.floor($scope.currentState.volume)}).done();
    };

    $scope.onSliderDown = function () {
      $scope.isSliderDragging = true;
    };

    $scope.onSliderUp = function () {
      // Don't re-enable polling immediately — the seek triggered by ng-change is
      // async, and the poll could otherwise snap the slider back to the old
      // position before the seek lands. seekTrack()'s timeout re-enables it.
      setTimeout(function () {
        $scope.isSliderDragging = false;
      }, 300);
    };

    // Update playback position every 200ms
    var positionUpdateInterval = setInterval(function () {
      if ($scope.ready && !$scope.currentState.paused && !$scope.isSliderDragging) {
        mopidy.playback.getTimePosition().done(function (position) {
          if (position !== undefined && position !== null) {
            $scope.$apply(function () {
              setPositionSilently(position);
            });
          }
        });
      }
    }, 200);
  })
  // Drag-and-drop reordering for the queue. Uses Pointer Events so it works with
  // both a mouse and touch (phones). Dragging starts from an element with class
  // "drag-handle"; each reorderable row is marked with the "data-sortable-item"
  // attribute. As the pointer moves, the bound array (dnd-sortable) is reordered
  // live so the rows shift under the finger; on release, dnd-on-sort is evaluated
  // with $from / $to (the start and end indices) to commit the change.
  .directive('dndSortable', function () {
    return {
      restrict: 'A',
      link: function (scope, element, attrs) {
        var listEl = element[0];
        var startIndex = null;   // row index where the drag began
        var currentIndex = null; // row index the dragged item currently occupies
        var activePointer = null;

        function itemRows() {
          return Array.prototype.slice.call(
            listEl.querySelectorAll('[data-sortable-item]')
          );
        }

        function onDown(e) {
          var handle = e.target.closest ? e.target.closest('.drag-handle') : null;
          if (!handle) {
            return;
          }
          var row = handle.closest('[data-sortable-item]');
          if (!row) {
            return;
          }
          startIndex = itemRows().indexOf(row);
          if (startIndex < 0) {
            startIndex = null;
            return;
          }
          currentIndex = startIndex;
          activePointer = e.pointerId;
          e.preventDefault();
          try { listEl.setPointerCapture(activePointer); } catch (err) { /* ignore */ }
          row.classList.add('dnd-dragging');
          scope.$apply(function () { scope.isSortingQueue = true; });
        }

        function onMove(e) {
          if (startIndex === null) {
            return;
          }
          e.preventDefault();
          var rows = itemRows();
          var y = e.clientY;
          var target = rows.length - 1;
          for (var i = 0; i < rows.length; i++) {
            var r = rows[i].getBoundingClientRect();
            if (y < r.top + r.height / 2) { target = i; break; }
          }
          if (target !== currentIndex && target >= 0) {
            scope.$apply(function () {
              var arr = scope.$eval(attrs.dndSortable);
              var moved = arr.splice(currentIndex, 1)[0];
              arr.splice(target, 0, moved);
            });
            currentIndex = target;
          }
        }

        function onUp() {
          if (startIndex === null) {
            return;
          }
          try { listEl.releasePointerCapture(activePointer); } catch (err) { /* ignore */ }
          itemRows().forEach(function (r) { r.classList.remove('dnd-dragging'); });
          var from = startIndex, to = currentIndex;
          startIndex = null;
          currentIndex = null;
          activePointer = null;
          scope.$apply(function () {
            scope.isSortingQueue = false;
            scope.$eval(attrs.dndOnSort, { $from: from, $to: to });
          });
        }

        listEl.addEventListener('pointerdown', onDown);
        listEl.addEventListener('pointermove', onMove);
        listEl.addEventListener('pointerup', onUp);
        listEl.addEventListener('pointercancel', onUp);
      }
    };
  });

function getPrioritizedSources (availablesources, sourceprio, blacklist) {
    const blacklistSet = new Set(blacklist); //eliminate duplicates
    const availableSet = new Set(availablesources);
    const prioritized = sourceprio.filter(src => availableSet.has(src) && !blacklistSet.has(src));
    const remaining = availablesources.filter(src => !blacklistSet.has(src) && !prioritized.includes(src));
    return [...prioritized, ...remaining];
}

function findFirstUri (obj) {
  if (typeof obj !== 'object' || obj === null) return null;

  if ('uri' in obj && typeof obj.uri === 'string') {
    return obj.uri;
  }

  for (const key in obj) {
    if (obj.hasOwnProperty(key)) {
      const found = findFirstUri(obj[key]);
      if (found) return found;
    }
  }

  return null;
}

function getSource (result) {
  var uri = findFirstUri(result);
  if (uri) {
    return uri.split(':', '1')[0];
  }
  return ""
}
