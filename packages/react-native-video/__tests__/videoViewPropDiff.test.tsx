import { beforeEach, expect, test } from 'bun:test';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { resetNativeMocks, viewManagers } from './helpers/nativeMocks';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { default: VideoView } = await import('../src/core/video-view/VideoView');

beforeEach(resetNativeMocks);

const nativePlayer = { name: 'native-player' };
const player = { __getNativePlayer: () => nativePlayer } as any;
const otherNativePlayer = { name: 'other-native-player' };
const otherPlayer = {
  __getNativePlayer: () => otherNativePlayer,
} as any;

const NATIVE_PROPS = [
  'player',
  'controls',
  'pictureInPicture',
  'autoEnterPictureInPicture',
  'resizeMode',
  'keepScreenAwake',
  'surfaceType',
  'controlsStyles',
  'fullscreenOrientation',
  'fullscreenAutorotate',
  'subtitleStyle',
] as const;

const view = (props: Record<string, unknown> = {}) =>
  React.createElement(VideoView as any, { player, ...props });

function mount(props: Record<string, unknown> = {}) {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(view(props));
  });
  const native = renderer.root.findByType('RNCVideoView' as any);
  act(() => {
    native.props.onNitroIdChange({
      nativeEvent: { nitroId: native.props.nitroId },
    });
  });
  return renderer;
}

const manager = () => viewManagers.created.at(-1)! as any;

// Turn the eleven native props into accessors, so every assignment that crosses the
// manager counts as one bridge call.
function countAssignments() {
  const counts = Object.fromEntries(
    NATIVE_PROPS.map((key) => [key, 0])
  ) as Record<(typeof NATIVE_PROPS)[number], number>;

  for (const key of NATIVE_PROPS) {
    let value = manager()[key];
    Object.defineProperty(manager(), key, {
      configurable: true,
      enumerable: true,
      get: () => value,
      set: (next) => {
        value = next;
        counts[key]++;
      },
    });
  }

  return counts;
}

const totalAssignments = (counts: Record<string, number>) =>
  Object.values(counts).reduce((sum, count) => sum + count, 0);

test('64 redraws with new but equal inline styles make zero bridge calls', () => {
  const props = () => ({
    controlsStyles: { hideSeekBar: false, hidePlayPause: true },
    subtitleStyle: {
      fontScale: 1.25,
      foregroundColor: '#ffffff',
      backgroundColor: '',
    },
  });

  const renderer = mount(props());
  const counts = countAssignments();

  for (let redraw = 0; redraw < 64; redraw++) {
    act(() => {
      renderer.update(view(props()));
    });
  }

  expect(totalAssignments(counts)).toBe(0);
});

test('equal inline styles and empty-string-only subtitle changes are not sent', () => {
  const initial = {
    controlsStyles: { hidePlayPause: true },
    subtitleStyle: { foregroundColor: '#ffffff', backgroundColor: '' },
  };
  const renderer = mount(initial);
  const counts = countAssignments();

  act(() => {
    renderer.update(
      view({
        controlsStyles: { hidePlayPause: true },
        subtitleStyle: { foregroundColor: '#ffffff', backgroundColor: '' },
      })
    );
  });
  expect(totalAssignments(counts)).toBe(0);

  // Different empty field, same value after filtering: still the same subtitle style.
  act(() => {
    renderer.update(
      view({
        controlsStyles: { hidePlayPause: true },
        subtitleStyle: { foregroundColor: '#ffffff', windowColor: '' },
      })
    );
  });
  expect(totalAssignments(counts)).toBe(0);

  act(() => {
    renderer.update(
      view({
        controlsStyles: { hidePlayPause: true },
        subtitleStyle: { foregroundColor: '#ff0000', backgroundColor: '' },
      })
    );
  });
  expect(counts.subtitleStyle).toBe(1);
  expect(totalAssignments(counts)).toBe(1);
});

test('a player swap and a resize mode change are sent on the next redraw', () => {
  const renderer = mount();
  const counts = countAssignments();

  act(() => {
    renderer.update(view({ player: otherPlayer }));
  });
  expect(counts.player).toBe(1);
  expect(totalAssignments(counts)).toBe(1);

  act(() => {
    renderer.update(view({ player: otherPlayer, resizeMode: 'cover' }));
  });
  expect(counts.resizeMode).toBe(1);
  expect(totalAssignments(counts)).toBe(2);
});

test('every one of the eleven changed props reaches native on its own', () => {
  const initial = {
    controls: false,
    pictureInPicture: false,
    autoEnterPictureInPicture: false,
    resizeMode: 'none',
    keepScreenAwake: true,
    surfaceType: 'surface',
    controlsStyles: { hideSeekBar: false },
    fullscreenOrientation: 'all',
    fullscreenAutorotate: true,
    subtitleStyle: { fontScale: 1 },
  };
  const changes: Record<string, Record<string, unknown>> = {
    player: { player: otherPlayer },
    controls: { controls: true },
    pictureInPicture: { pictureInPicture: true },
    autoEnterPictureInPicture: { autoEnterPictureInPicture: true },
    resizeMode: { resizeMode: 'cover' },
    keepScreenAwake: { keepScreenAwake: false },
    surfaceType: { surfaceType: 'texture' },
    controlsStyles: { controlsStyles: { hideSeekBar: true } },
    fullscreenOrientation: { fullscreenOrientation: 'landscape' },
    fullscreenAutorotate: { fullscreenAutorotate: false },
    subtitleStyle: { subtitleStyle: { fontScale: 2 } },
  };

  for (const key of NATIVE_PROPS) {
    const renderer = mount(initial);
    const counts = countAssignments();

    act(() => {
      renderer.update(view({ ...initial, ...changes[key] }));
    });

    expect(counts[key]).toBe(1);
    expect(totalAssignments(counts)).toBe(1);
    act(() => renderer.unmount());
  }
});
