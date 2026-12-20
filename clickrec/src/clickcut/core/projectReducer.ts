import type { CleanMainStatus, TakePipSnapshot } from '../../combined/project';
import {
  Marker,
  ProjectSettings,
  ProjectState,
  Segment,
  SerializedProjectSession,
  SortMode,
  StreamInfo,
  Take,
} from '../types/project';
import {
  clampImageDurationSec,
  DEFAULT_IMAGE_DURATION_SEC,
  DEFAULT_IMAGE_TRANSFORM,
  type ImageTransform,
  type TakeImageOverlay,
} from '../types/images';
import { clampOverlayRange, sortOverlays } from './imageOverlays';
import {
  buildSegmentsFromMarkers,
  DEFAULT_SETTINGS,
  normalizeMarkers,
  parseObsTimestamp,
  sortTakes,
} from './timeline';

export type ProjectAction =
  | { type: 'ADD_TAKES'; takes: Take[] }
  | { type: 'ADD_IMAGE_SLIDES'; slides: Take[]; insertAfterTakeId?: string | null }
  | { type: 'REMOVE_TAKE'; takeId: string }
  | { type: 'REORDER_TAKES'; activeId: string; overId: string }
  | { type: 'SET_SORT_MODE'; sortMode: SortMode }
  | { type: 'SET_ACTIVE_TAKE'; takeId: string | null }
  | { type: 'SELECT_MARKER'; markerId: string | null }
  | { type: 'SELECT_OVERLAY'; overlayId: string | null }
  | { type: 'TOGGLE_TRIM_APPLIED'; value?: boolean }
  | { type: 'UPDATE_TAKE_SCAN_PROGRESS'; takeId: string; progress: number }
  | {
      type: 'COMPLETE_TAKE_SCAN';
      takeId: string;
      duration: number;
      streamInfo: StreamInfo;
      waveformPeaks: Float32Array;
      preservedMarkers?: Marker[];
      preservedSegments?: Segment[];
    }
  | { type: 'FAIL_TAKE_SCAN'; takeId: string; error: string }
  | { type: 'START_TAKE_RESCAN'; takeId: string; audioTrackIndex?: number }
  | { type: 'ADD_MARKER'; takeId: string; time: number }
  | { type: 'MOVE_MARKER'; takeId: string; markerId: string; time: number }
  | { type: 'DELETE_MARKER'; takeId: string; markerId: string }
  | { type: 'TOGGLE_SEGMENT'; takeId: string; segmentId: string }
  | { type: 'UPDATE_SLIDE_DURATION'; takeId: string; durationSec: number }
  | { type: 'UPDATE_SLIDE_TRANSFORM'; takeId: string; transform: ImageTransform }
  | { type: 'ADD_TAKE_OVERLAY'; takeId: string; overlay: TakeImageOverlay }
  | {
      type: 'UPDATE_TAKE_OVERLAY';
      takeId: string;
      overlayId: string;
      patch: Partial<TakeImageOverlay>;
      clampMode?: 'move' | 'resize-start' | 'resize-end';
    }
  | { type: 'DELETE_TAKE_OVERLAY'; takeId: string; overlayId: string }
  | { type: 'UPDATE_SETTINGS'; settings: Partial<ProjectSettings> }
  | {
      type: 'SYNC_TAKE_HOST_METADATA';
      updates: Array<{
        takeId: string;
        cleanMainFile?: File | null;
        cleanMainStatus?: CleanMainStatus;
        pipHistory?: TakePipSnapshot[];
        recordedAt?: number;
      }>;
    }
  | {
      type: 'HYDRATE_IMAGE_FILES';
      imageFiles: ReadonlyMap<string, File>;
      session?: SerializedProjectSession | null;
    }
  | {
      type: 'RESTORE_SESSION_METADATA';
      session: SerializedProjectSession;
      imageFiles?: ReadonlyMap<string, File>;
    }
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
    selectedOverlayId: null,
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

export function createImageSlideTake(
  file: File,
  imageFilename: string,
  naturalWidth: number,
  naturalHeight: number,
  durationSec = DEFAULT_IMAGE_DURATION_SEC,
  id?: string,
): Take {
  const duration = clampImageDurationSec(durationSec);
  const w = naturalWidth > 0 ? naturalWidth : 1920;
  const h = naturalHeight > 0 ? naturalHeight : 1080;
  return {
    id: id ?? `slide-${crypto.randomUUID()}`,
    file,
    filename: imageFilename,
    fileSize: file.size,
    container: 'mp4',
    duration,
    obsTimestamp: null,
    lastModified: file.lastModified,
    streamInfo: {
      videoCodec: '',
      videoCodecString: '',
      width: 1920,
      height: 1080,
      fps: 30,
      rotation: 0,
      descriptionHex: '',
      audioCodec: '',
      sampleRate: 48000,
      channels: 2,
      audioTracks: [],
    },
    selectedAudioTrackIndex: 0,
    markers: [],
    segments: [
      {
        id: 'seg-slide',
        start: 0,
        end: duration,
        role: 'middle',
        excluded: false,
      },
    ],
    waveformPeaks: new Float32Array(0),
    scanStatus: 'ready',
    scanProgress: 1,
    kind: 'image',
    imageFilename,
    imageTransform: DEFAULT_IMAGE_TRANSFORM(w, h),
    naturalWidth: w,
    naturalHeight: h,
    overlays: [],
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
    markers: [],
    segments: [],
    waveformPeaks: new Float32Array(0),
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
  'ADD_IMAGE_SLIDES',
  'REMOVE_TAKE',
  'REORDER_TAKES',
  'SET_SORT_MODE',
  'ADD_MARKER',
  'MOVE_MARKER',
  'DELETE_MARKER',
  'TOGGLE_SEGMENT',
  'UPDATE_SLIDE_DURATION',
  'UPDATE_SLIDE_TRANSFORM',
  'ADD_TAKE_OVERLAY',
  'UPDATE_TAKE_OVERLAY',
  'DELETE_TAKE_OVERLAY',
  'UPDATE_SETTINGS',
]);

function applyProjectAction(state: ProjectState, action: ProjectAction): ProjectState {
  switch (action.type) {
    case 'ADD_TAKES': {
      const existingKeys = new Set(
        state.takes.filter((t) => t.kind !== 'image').map((t) => `${t.filename}:${t.fileSize}`),
      );
      const uniqueNew = action.takes.filter(
        (t) => t.kind === 'image' || !existingKeys.has(`${t.filename}:${t.fileSize}`),
      );
      if (uniqueNew.length === 0) return state;
      const merged = sortTakes([...state.takes, ...uniqueNew], state.sortMode);
      return {
        ...state,
        takes: merged,
        activeTakeId: state.activeTakeId ?? merged[0]?.id ?? null,
      };
    }

    case 'ADD_IMAGE_SLIDES': {
      if (action.slides.length === 0) return state;
      const anchorId =
        action.insertAfterTakeId !== undefined
          ? action.insertAfterTakeId
          : state.activeTakeId;
      const idx = anchorId ? state.takes.findIndex((t) => t.id === anchorId) : -1;
      const nextTakes = [...state.takes];
      if (idx >= 0) {
        nextTakes.splice(idx + 1, 0, ...action.slides);
      } else {
        nextTakes.push(...action.slides);
      }
      return {
        ...state,
        sortMode: 'manual',
        takes: nextTakes,
        activeTakeId: action.slides[0].id,
        selectedMarkerId: null,
        selectedOverlayId: null,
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
        selectedOverlayId: null,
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
        selectedOverlayId: null,
      };
    }

    case 'SELECT_MARKER': {
      return {
        ...state,
        selectedMarkerId: action.markerId,
        ...(action.markerId ? { selectedOverlayId: null } : {}),
      };
    }

    case 'SELECT_OVERLAY': {
      return {
        ...state,
        selectedOverlayId: action.overlayId,
        ...(action.overlayId ? { selectedMarkerId: null } : {}),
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
          const markers = action.preservedMarkers
            ? normalizeMarkers(action.preservedMarkers, action.duration)
            : normalizeMarkers(t.markers, action.duration);
          const segments = action.preservedSegments
            ? action.preservedSegments
            : buildSegmentsFromMarkers(action.duration, markers, t.segments, false);
          return {
            ...t,
            duration: action.duration,
            streamInfo: action.streamInfo,
            waveformPeaks: action.waveformPeaks,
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
                selectedAudioTrackIndex: action.audioTrackIndex ?? t.selectedAudioTrackIndex,
                scanStatus: 'scanning',
                scanProgress: 0,
                scanError: undefined,
              }
            : t,
        ),
      };
    }

    case 'ADD_MARKER': {
      let createdMarkerId: string | null = null;
      const nextTakes = state.takes.map((t) => {
        if (t.id !== action.takeId || t.duration <= 0) return t;
        const newMarker: Marker = {
          id: `manual-${crypto.randomUUID().slice(0, 8)}`,
          time: Number(action.time.toFixed(4)),
          source: 'manual',
        };
        createdMarkerId = newMarker.id;
        const markers = normalizeMarkers([...t.markers, newMarker], t.duration);
        const segments = buildSegmentsFromMarkers(t.duration, markers, t.segments, true);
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
          const segments = buildSegmentsFromMarkers(t.duration, markers, t.segments, true);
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
          const segments = buildSegmentsFromMarkers(t.duration, markers, t.segments, true);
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

    case 'UPDATE_SLIDE_DURATION': {
      const dur = clampImageDurationSec(action.durationSec);
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || t.kind !== 'image') return t;
          const prevSeg = t.segments[0];
          return {
            ...t,
            duration: dur,
            segments: [
              {
                id: prevSeg?.id ?? 'seg-slide',
                start: 0,
                end: dur,
                role: 'middle',
                excluded: Boolean(prevSeg?.excluded),
              },
            ],
          };
        }),
      };
    }

    case 'UPDATE_SLIDE_TRANSFORM': {
      return {
        ...state,
        takes: state.takes.map((t) =>
          t.id === action.takeId && t.kind === 'image'
            ? { ...t, imageTransform: action.transform }
            : t,
        ),
      };
    }

    case 'ADD_TAKE_OVERLAY': {
      return {
        ...state,
        selectedOverlayId: action.overlay.id,
        selectedMarkerId: null,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || t.kind === 'image') return t;
          const nextOverlays = sortOverlays([...(t.overlays ?? []), action.overlay]);
          return { ...t, overlays: nextOverlays };
        }),
      };
    }

    case 'UPDATE_TAKE_OVERLAY': {
      return {
        ...state,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || t.kind === 'image') return t;
          const existing = t.overlays ?? [];
          const target = existing.find((ov) => ov.id === action.overlayId);
          if (!target) return t;
          const merged: TakeImageOverlay = { ...target, ...action.patch };
          if (
            action.patch.startSec !== undefined ||
            action.patch.endSec !== undefined ||
            action.clampMode !== undefined
          ) {
            const clamped = clampOverlayRange(
              existing,
              action.overlayId,
              merged.startSec,
              merged.endSec,
              t.duration > 0 ? t.duration : merged.endSec,
              action.clampMode ?? 'move',
            );
            merged.startSec = clamped.startSec;
            merged.endSec = clamped.endSec;
          }
          const updated = existing.map((ov) => (ov.id === action.overlayId ? merged : ov));
          return { ...t, overlays: sortOverlays(updated) };
        }),
      };
    }

    case 'DELETE_TAKE_OVERLAY': {
      return {
        ...state,
        selectedOverlayId:
          state.selectedOverlayId === action.overlayId ? null : state.selectedOverlayId,
        takes: state.takes.map((t) => {
          if (t.id !== action.takeId || !t.overlays) return t;
          return {
            ...t,
            overlays: t.overlays.filter((ov) => ov.id !== action.overlayId),
          };
        }),
      };
    }

    case 'UPDATE_SETTINGS': {
      return {
        ...state,
        settings: { ...state.settings, ...action.settings },
      };
    }

    case 'RESTORE_SESSION_METADATA': {
      const { session, imageFiles } = action;
      const byExact = new Map(
        session.takes.map((st) => [`${st.filename}:${st.fileSize}`, st]),
      );
      const byName = new Map(session.takes.map((st) => [st.filename, st]));
      const matchedSessionNames = new Set<string>();

      const hydrateOverlays = (
        rawOverlays: readonly Omit<TakeImageOverlay, 'imageFile'>[] | undefined,
      ): TakeImageOverlay[] | undefined => {
        if (!rawOverlays || rawOverlays.length === 0) return undefined;
        return sortOverlays(
          rawOverlays.map((ov) => {
            const file = imageFiles?.get(ov.imageFilename);
            return {
              ...ov,
              ...(file ? { imageFile: file } : {}),
            };
          }),
        );
      };

      const restoredTakes = state.takes.map((t) => {
        const match =
          byExact.get(`${t.filename}:${t.fileSize}`) ?? byName.get(t.filename);
        if (!match) return t;
        matchedSessionNames.add(match.filename);

        if (match.kind === 'image' || t.kind === 'image') {
          const dur = clampImageDurationSec(match.duration ?? t.duration);
          const segs =
            match.segments.length > 0
              ? match.segments
              : [
                  {
                    id: 'seg-slide',
                    start: 0,
                    end: dur,
                    role: 'middle' as const,
                    excluded: false,
                  },
                ];
          return {
            ...t,
            kind: 'image' as const,
            duration: dur,
            segments: segs,
            imageFilename: match.imageFilename ?? t.imageFilename ?? t.filename,
            imageTransform: match.imageTransform ?? t.imageTransform,
            naturalWidth: match.naturalWidth ?? t.naturalWidth,
            naturalHeight: match.naturalHeight ?? t.naturalHeight,
          };
        }

        const segments =
          match.segments.length > 0 && t.duration > 0
            ? match.segments
            : buildSegmentsFromMarkers(t.duration, match.markers);
        const overlays = hydrateOverlays(match.overlays);
        return {
          ...t,
          selectedAudioTrackIndex: match.selectedAudioTrackIndex,
          markers: normalizeMarkers(
            match.markers,
            t.duration > 0 ? t.duration : Number.MAX_SAFE_INTEGER,
          ),
          segments,
          ...(overlays ? { overlays } : {}),
        };
      });

      // Rehydrate standalone image slides stored in the session that were not already in state.takes
      if (imageFiles) {
        for (const st of session.takes) {
          if (st.kind !== 'image' || matchedSessionNames.has(st.filename)) continue;
          const imgKey = st.imageFilename ?? st.filename;
          const file = imageFiles.get(imgKey);
          if (!file) continue;
          const dur = clampImageDurationSec(st.duration ?? DEFAULT_IMAGE_DURATION_SEC);
          const slide = createImageSlideTake(
            file,
            imgKey,
            st.naturalWidth ?? 1920,
            st.naturalHeight ?? 1080,
            dur,
          );
          if (st.imageTransform) slide.imageTransform = st.imageTransform;
          if (st.segments.length > 0) slide.segments = st.segments;
          restoredTakes.push(slide);
        }
      }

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

    case 'SYNC_TAKE_HOST_METADATA': {
      if (action.updates.length === 0) return state;
      const byId = new Map(action.updates.map((u) => [u.takeId, u]));
      let changed = false;
      const nextTakes = state.takes.map((t) => {
        const upd = byId.get(t.id);
        if (!upd) return t;
        const nextCleanFile =
          upd.cleanMainFile !== undefined ? upd.cleanMainFile : t.cleanMainFile;
        const nextCleanStatus =
          upd.cleanMainStatus !== undefined ? upd.cleanMainStatus : t.cleanMainStatus;
        const nextPipHistory =
          upd.pipHistory !== undefined ? upd.pipHistory : t.pipHistory;
        const nextRecordedAt =
          upd.recordedAt !== undefined ? upd.recordedAt : t.recordedAt;
        if (
          nextCleanFile === t.cleanMainFile &&
          nextCleanStatus === t.cleanMainStatus &&
          nextPipHistory === t.pipHistory &&
          nextRecordedAt === t.recordedAt
        ) {
          return t;
        }
        changed = true;
        return {
          ...t,
          cleanMainFile: nextCleanFile,
          cleanMainStatus: nextCleanStatus,
          pipHistory: nextPipHistory,
          recordedAt: nextRecordedAt,
        };
      });
      return changed ? { ...state, takes: nextTakes } : state;
    }

    case 'HYDRATE_IMAGE_FILES': {
      const { imageFiles, session } = action;
      if (imageFiles.size === 0) return state;
      let changed = false;
      const nextTakes = state.takes.map((t) => {
        if (t.kind === 'image') {
          const key = t.imageFilename ?? t.filename;
          const file = imageFiles.get(key);
          if (file && t.file !== file) {
            changed = true;
            return { ...t, file, fileSize: file.size };
          }
          return t;
        }
        if (t.overlays && t.overlays.length > 0) {
          let ovChanged = false;
          const nextOverlays = t.overlays.map((ov) => {
            if (ov.imageFile) return ov;
            const file = imageFiles.get(ov.imageFilename);
            if (file) {
              ovChanged = true;
              return { ...ov, imageFile: file };
            }
            return ov;
          });
          if (ovChanged) {
            changed = true;
            return { ...t, overlays: nextOverlays };
          }
        }
        return t;
      });

      if (session) {
        const existingNames = new Set(nextTakes.map((t) => t.filename));
        for (const st of session.takes) {
          if (st.kind !== 'image' || existingNames.has(st.filename)) continue;
          const imgKey = st.imageFilename ?? st.filename;
          const file = imageFiles.get(imgKey);
          if (!file) continue;
          const dur = clampImageDurationSec(st.duration ?? DEFAULT_IMAGE_DURATION_SEC);
          const slide = createImageSlideTake(
            file,
            imgKey,
            st.naturalWidth ?? 1920,
            st.naturalHeight ?? 1080,
            dur,
          );
          if (st.imageTransform) slide.imageTransform = st.imageTransform;
          if (st.segments.length > 0) slide.segments = st.segments;
          nextTakes.push(slide);
          existingNames.add(slide.filename);
          changed = true;
        }
      }

      return changed ? { ...state, takes: nextTakes } : state;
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
