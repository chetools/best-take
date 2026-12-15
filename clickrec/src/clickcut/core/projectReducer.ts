import { detectClicksFromEnvelope } from '../dsp/clickerDetector';
import {
  CalibrationResult,
  ClickerEnvelope,
  Marker,
  ProjectSettings,
  ProjectState,
  Segment,
  SegmentRule,
  SerializedProjectSession,
  SortMode,
  StreamInfo,
  Take,
} from '../types/project';
import {
  buildSegmentsFromMarkers,
  DEFAULT_SETTINGS,
  normalizeMarkers,
  parseObsTimestamp,
  sortTakes,
} from './timeline';

export type ProjectAction =
  | { type: 'ADD_TAKES'; takes: Take[] }
  | { type: 'REMOVE_TAKE'; takeId: string }
  | { type: 'REORDER_TAKES'; activeId: string; overId: string }
  | { type: 'SET_SORT_MODE'; sortMode: SortMode }
  | { type: 'SET_ACTIVE_TAKE'; takeId: string | null }
  | { type: 'SELECT_MARKER'; markerId: string | null }
  | { type: 'TOGGLE_TRIM_APPLIED'; value?: boolean }
  | { type: 'UPDATE_TAKE_SCAN_PROGRESS'; takeId: string; progress: number }
  | {
      type: 'COMPLETE_TAKE_SCAN';
      takeId: string;
      duration: number;
      streamInfo: StreamInfo;
      waveformPeaks: Float32Array;
      envelope: ClickerEnvelope;
      preservedMarkers?: Marker[];
      preservedSegments?: Segment[];
    }
  | { type: 'FAIL_TAKE_SCAN'; takeId: string; error: string }
  | { type: 'START_TAKE_RESCAN'; takeId: string; hpfCutoffHz?: number; audioTrackIndex?: number }
  | { type: 'SET_TAKE_SENSITIVITY'; takeId: string; sensitivity: number }
  | { type: 'ADD_MARKER'; takeId: string; time: number; source?: 'auto' | 'manual' }
  | { type: 'MOVE_MARKER'; takeId: string; markerId: string; time: number }
  | { type: 'DELETE_MARKER'; takeId: string; markerId: string }
  | { type: 'RESET_AUTO_MARKERS'; takeId: string }
  | { type: 'TOGGLE_SEGMENT'; takeId: string; segmentId: string }
  | { type: 'APPLY_SEGMENT_RULE'; rule: SegmentRule; applyToAllTakes?: boolean }
  | { type: 'UPDATE_SETTINGS'; settings: Partial<ProjectSettings>; applyPaddingToAll?: boolean }
  | { type: 'SET_TAKE_PADDING'; takeId: string; clickPaddingSec: number }
  | { type: 'APPLY_CALIBRATION'; takeId: string | null; calibration: CalibrationResult; applyToAll: boolean }
  | { type: 'RESTORE_SESSION_METADATA'; session: SerializedProjectSession }
  | { type: 'CLEAR_PROJECT' }
  | { type: 'UNDO' }
  | { type: 'REDO' };

export interface ProjectStoreState {
  present: ProjectState;
  past: ProjectState[];
  future: ProjectState[];
}

const MAX_HISTORY = 60;

export function createInitialProjectState(): ProjectState {
  return {
    takes: [],
    activeTakeId: null,
    selectedMarkerId: null,
    sortMode: 'obs_filename',
    trimApplied: false,
    settings: { ...DEFAULT_SETTINGS },
  };
}

export function createInitialStoreState(): ProjectStoreState {
  return {
    present: createInitialProjectState(),
    past: [],
    future: [],
  };
}

export function createPendingTake(
  file: File,
  settings: ProjectSettings,
  id?: string,
): Take {
  const lower = file.name.toLowerCase();
  const container: 'mp4' | 'mkv' = lower.endsWith('.mkv') ? 'mkv' : 'mp4';
  return {
    id: id ?? `take-${crypto.randomUUID()}`,
    file,
    filename: file.name,
    fileSize: file.size,
    container,
    duration: 0,
    obsTimestamp: parseObsTimestamp(file.name),
    lastModified: file.lastModified,
    streamInfo: {
      videoCodec: '',
      videoCodecString: '',
      width: 0,
      height: 0,
      fps: 30,
      rotation: 0,
      descriptionHex: '',
      audioCodec: '',
      sampleRate: 48000,
      channels: 2,
      audioTracks: [],
    },
    selectedAudioTrackIndex: settings.defaultAudioTrackIndex,
    sensitivity: 0.55,
    hpfCutoffHz: settings.defaultHpfCutoffHz,
    clickPaddingSec: settings.globalClickPaddingSec,
    markers: [],
    segments: [],
    waveformPeaks: new Float32Array(0),
    envelope: null,
    scanStatus: 'scanning',
    scanProgress: 0,
  };
}

function arrayMove<T>(arr: T[], from: number, to: number): T[] {
  const copy = [...arr];
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item);
  return copy;
}

const UNDOABLE_ACTIONS = new Set<ProjectAction['type']>([
  'REMOVE_TAKE',
  'REORDER_TAKES',
  'SET_SORT_MODE',
  'SET_TAKE_SENSITIVITY',
  'ADD_MARKER',
  'MOVE_MARKER',
  'DELETE_MARKER',
  'RESET_AUTO_MARKERS',
  'TOGGLE_SEGMENT',
  'APPLY_SEGMENT_RULE',
  'UPDATE_SETTINGS',
  'SET_TAKE_PADDING',
  'APPLY_CALIBRATION',
]);

function applyProjectAction(state: ProjectState, action: ProjectAction): ProjectState {
  switch (action.type) {
    case 'ADD_TAKES': {
      const existingKeys = new Set(state.takes.map((t) => `${t.filename}:${t.fileSize}`));
      const uniqueNew = action.takes.filter(
        (t) => !existingKeys.has(`${t.filename}:${t.fileSize}`),
      );
      if (uniqueNew.length === 0) return state;
      const merged = sortTakes([...state.takes, ...uniqueNew], state.sortMode);
      return {
        ...state,
        takes: merged,
        activeTakeId: state.activeTakeId ?? merged[0]?.id ?? null,
      };
    }

    case 'REMOVE_TAKE': {
      const nextTakes = state.takes.filter((t) => t.id !== action.takeId);
      const nextActive =
        state.activeTakeId === action.takeId
          ? nextTakes[0]?.id ?? null
          : state.activeTakeId;
      return {
        ...state,
        takes: nextTakes,
        activeTakeId: nextActive,
        selectedMarkerId: null,
      };
    }

    case 'REORDER_TAKES': {
      const oldIdx = state.takes.findIndex((t) => t.id === action.activeId);
      const newIdx = state.takes.findIndex((t) => t.id === action.overId);
      if (oldIdx === -1 || newIdx === -1 || oldIdx === newIdx) return state;
      return {
        ...state,
        sortMode: 'manual',
        takes: arrayMove(state.takes, oldIdx, newIdx),
      };
    }

    case 'SET_SORT_MODE': {
      return {
        ...state,
        sortMode: action.sortMode,
        takes: sortTakes(state.takes, action.sortMode),
      };
    }

    case 'SET_ACTIVE_TAKE': {
      if (state.activeTakeId === action.takeId) return state;
      return {
        ...state,
        activeTakeId: action.takeId,
        selectedMarkerId: null,
      };
    }

    case 'SELECT_MARKER': {
      return {
        ...state,
        selectedMarkerId: action.markerId,
      };
    }

    case 'TOGGLE_TRIM_APPLIED': {
      return {
        ...state,
        trimApplied: action.value ?? !state.trimApplied,
      };
    }

    case 'UPDATE_TAKE_SCAN_PROGRESS': {
      return {
        ...state,
        takes: state.takes.map((t) =>
          t.id === action.takeId
            ? { ...t, scanStatus: 'scanning', scanProgress: action.progress }
            : t,
        ),
      };
    }

    case 'COMPLETE_TAKE_SCAN': {
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId) return t;
          const autoMarkers = detectClicksFromEnvelope(
            action.envelope,
            t.sensitivity,
            action.duration,
            t.id.slice(0, 8),
          );
          const manualMarkers = t.markers.filter((m) => m.source === 'manual');
          const markers = action.preservedMarkers
            ? normalizeMarkers(action.preservedMarkers, action.duration)
            : normalizeMarkers([...autoMarkers, ...manualMarkers], action.duration);
          const segments = action.preservedSegments
            ? action.preservedSegments
            : buildSegmentsFromMarkers(
                action.duration,
                markers,
                state.settings.segmentRule,
                t.segments,
                false,
              );
          return {
            ...t,
            duration: action.duration,
            streamInfo: action.streamInfo,
            waveformPeaks: action.waveformPeaks,
            envelope: action.envelope,
            markers,
            segments,
            scanStatus: 'ready',
            scanProgress: 1,
            scanError: undefined,
          };
        }),
      };
    }

    case 'FAIL_TAKE_SCAN': {
      return {
        ...state,
        takes: state.takes.map((t) =>
          t.id === action.takeId
            ? { ...t, scanStatus: 'error', scanError: action.error }
            : t,
        ),
      };
    }

    case 'START_TAKE_RESCAN': {
      return {
        ...state,
        takes: state.takes.map((t) =>
          t.id === action.takeId
            ? {
                ...t,
                hpfCutoffHz: action.hpfCutoffHz ?? t.hpfCutoffHz,
                selectedAudioTrackIndex: action.audioTrackIndex ?? t.selectedAudioTrackIndex,
                scanStatus: 'scanning',
                scanProgress: 0,
                scanError: undefined,
              }
            : t,
        ),
      };
    }

    case 'SET_TAKE_SENSITIVITY': {
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId) return t;
          const sensitivity = Math.min(1, Math.max(0, action.sensitivity));
          if (!t.envelope) {
            return { ...t, sensitivity };
          }
          const autoMarkers = detectClicksFromEnvelope(
            t.envelope,
            sensitivity,
            t.duration,
            t.id.slice(0, 8),
          );
          const manualMarkers = t.markers.filter((m) => m.source === 'manual');
          const markers = normalizeMarkers([...autoMarkers, ...manualMarkers], t.duration);
          const segments = buildSegmentsFromMarkers(
            t.duration,
            markers,
            state.settings.segmentRule,
            t.segments,
            true,
          );
          return {
            ...t,
            sensitivity,
            markers,
            segments,
          };
        }),
      };
    }

    case 'ADD_MARKER': {
      let createdMarkerId: string | null = null;
      const nextTakes = state.takes.map((t) => {
        if (t.id !== action.takeId || t.duration <= 0) return t;
        const newMarker: Marker = {
          id: `manual-${crypto.randomUUID().slice(0, 8)}`,
          time: Number(action.time.toFixed(4)),
          source: action.source ?? 'manual',
        };
        createdMarkerId = newMarker.id;
        const markers = normalizeMarkers([...t.markers, newMarker], t.duration);
        const segments = buildSegmentsFromMarkers(
          t.duration,
          markers,
          state.settings.segmentRule,
          t.segments,
          true,
        );
        return { ...t, markers, segments };
      });
      return {
        ...state,
        takes: nextTakes,
        selectedMarkerId: createdMarkerId ?? state.selectedMarkerId,
      };
    }

    case 'MOVE_MARKER': {
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || t.duration <= 0) return t;
          const updated = t.markers.map((m) =>
            m.id === action.markerId
              ? { ...m, time: Number(action.time.toFixed(4)), source: 'manual' as const }
              : m,
          );
          const markers = normalizeMarkers(updated, t.duration);
          const segments = buildSegmentsFromMarkers(
            t.duration,
            markers,
            state.settings.segmentRule,
            t.segments,
            true,
          );
          return { ...t, markers, segments };
        }),
      };
    }

    case 'DELETE_MARKER': {
      return {
        ...state,
        selectedMarkerId:
          state.selectedMarkerId === action.markerId ? null : state.selectedMarkerId,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId) return t;
          const markers = t.markers.filter((m) => m.id !== action.markerId);
          const segments = buildSegmentsFromMarkers(
            t.duration,
            markers,
            state.settings.segmentRule,
            t.segments,
            true,
          );
          return { ...t, markers, segments };
        }),
      };
    }

    case 'RESET_AUTO_MARKERS': {
      return {
        ...state,
        selectedMarkerId: null,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || !t.envelope) return t;
          const markers = detectClicksFromEnvelope(
            t.envelope,
            t.sensitivity,
            t.duration,
            t.id.slice(0, 8),
          );
          const segments = buildSegmentsFromMarkers(
            t.duration,
            markers,
            state.settings.segmentRule,
            undefined,
            false,
          );
          return { ...t, markers, segments };
        }),
      };
    }

    case 'TOGGLE_SEGMENT': {
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId) return t;
          return {
            ...t,
            segments: t.segments.map((s) =>
              s.id === action.segmentId
                ? { ...s, excluded: !s.excluded, userOverride: true }
                : s,
            ),
          };
        }),
      };
    }

    case 'APPLY_SEGMENT_RULE': {
      const nextSettings: ProjectSettings = {
        ...state.settings,
        segmentRule: action.rule,
      };
      return {
        ...state,
        settings: nextSettings,
        takes: action.applyToAllTakes
          ? state.takes.map((t) => ({
              ...t,
              segments: buildSegmentsFromMarkers(
                t.duration,
                t.markers,
                action.rule,
                undefined,
                false,
              ),
            }))
          : state.takes,
      };
    }

    case 'UPDATE_SETTINGS': {
      const nextSettings: ProjectSettings = {
        ...state.settings,
        ...action.settings,
      };
      return {
        ...state,
        settings: nextSettings,
        takes:
          action.applyPaddingToAll && action.settings.globalClickPaddingSec !== undefined
            ? state.takes.map((t) => ({
                ...t,
                clickPaddingSec: nextSettings.globalClickPaddingSec,
              }))
            : state.takes,
      };
    }

    case 'SET_TAKE_PADDING': {
      return {
        ...state,
        takes: state.takes.map((t) =>
          t.id === action.takeId
            ? { ...t, clickPaddingSec: Math.max(0, Math.min(2, action.clickPaddingSec)) }
            : t,
        ),
      };
    }

    case 'APPLY_CALIBRATION': {
      const { recommendedCutoffHz, recommendedSensitivity } = action.calibration;
      return {
        ...state,
        settings: action.applyToAll
          ? { ...state.settings, defaultHpfCutoffHz: recommendedCutoffHz }
          : state.settings,
        takes: state.takes.map((t) => {
          if (!action.applyToAll && t.id !== action.takeId) return t;
          return {
            ...t,
            sensitivity: recommendedSensitivity,
            hpfCutoffHz: recommendedCutoffHz,
            scanStatus: 'scanning',
            scanProgress: 0,
          };
        }),
      };
    }

    case 'RESTORE_SESSION_METADATA': {
      const { session } = action;
      const byExact = new Map(
        session.takes.map((st) => [`${st.filename}:${st.fileSize}`, st]),
      );
      const byName = new Map(session.takes.map((st) => [st.filename, st]));
      const restoredTakes = state.takes.map((t) => {
        const match =
          byExact.get(`${t.filename}:${t.fileSize}`) ?? byName.get(t.filename);
        if (!match) return t;
        const segments =
          match.segments.length > 0 && t.duration > 0
            ? match.segments
            : buildSegmentsFromMarkers(
                t.duration,
                match.markers,
                session.settings.segmentRule,
              );
        return {
          ...t,
          selectedAudioTrackIndex: match.selectedAudioTrackIndex,
          sensitivity: match.sensitivity,
          hpfCutoffHz: match.hpfCutoffHz,
          clickPaddingSec: match.clickPaddingSec,
          markers: match.markers,
          segments,
        };
      });

      // Preserve saved take ordering when filenames match
      const orderIndex = new Map(session.takes.map((st, idx) => [st.filename, idx]));
      const sorted =
        session.sortMode === 'manual'
          ? [...restoredTakes].sort((a, b) => {
              const ia = orderIndex.get(a.filename) ?? 9999;
              const ib = orderIndex.get(b.filename) ?? 9999;
              return ia - ib;
            })
          : sortTakes(restoredTakes, session.sortMode);

      return {
        ...state,
        sortMode: session.sortMode,
        trimApplied: session.trimApplied,
        settings: { ...DEFAULT_SETTINGS, ...session.settings },
        takes: sorted,
        activeTakeId: sorted[0]?.id ?? state.activeTakeId,
      };
    }

    case 'CLEAR_PROJECT': {
      return createInitialProjectState();
    }

    default:
      return state;
  }
}

export function projectStoreReducer(
  store: ProjectStoreState,
  action: ProjectAction,
): ProjectStoreState {
  if (action.type === 'UNDO') {
    if (store.past.length === 0) return store;
    const previous = store.past[store.past.length - 1];
    const nextPast = store.past.slice(0, -1);
    return {
      past: nextPast,
      present: previous,
      future: [store.present, ...store.future].slice(0, MAX_HISTORY),
    };
  }

  if (action.type === 'REDO') {
    if (store.future.length === 0) return store;
    const [next, ...restFuture] = store.future;
    return {
      past: [...store.past, store.present].slice(-MAX_HISTORY),
      present: next,
      future: restFuture,
    };
  }

  const nextPresent = applyProjectAction(store.present, action);
  if (nextPresent === store.present) return store;

  if (action.type === 'CLEAR_PROJECT') {
    return {
      past: [],
      present: nextPresent,
      future: [],
    };
  }

  if (UNDOABLE_ACTIONS.has(action.type)) {
    return {
      past: [...store.past, store.present].slice(-MAX_HISTORY),
      present: nextPresent,
      future: [],
    };
  }

  return {
    ...store,
    present: nextPresent,
  };
}
