import React from 'react';
import type { GestureType } from 'react-native-gesture-handler';
import { openDrawer, openMailDrawer, useDrawerStore, type DrawerName } from '../stores/drawer-store';

export interface DrawerEdge {
  gesture: GestureType;
  rowHitSlop: { left?: number; right?: number };
}

export const DrawerEdgeSwipeContext = React.createContext<DrawerEdge | null>(null);

export interface DrawerPull {
  start: () => void;
  move: (translationX: number) => void;
  end: (translationX: number, velocityX: number, success: boolean) => void;
}

const pulls = new Map<DrawerName, DrawerPull>();
let waiting: { name: DrawerName; translationX: number; released?: { velocityX: number; success: boolean } } | null = null;

export function registerDrawerPull(name: DrawerName, pull: DrawerPull): () => void {
  pulls.set(name, pull);
  if (waiting?.name === name) {
    const { translationX, released } = waiting;
    waiting = null;
    if (useDrawerStore.getState().open === name) {
      pull.start();
      pull.move(translationX);
      if (released) pull.end(translationX, released.velocityX, released.success);
    }
  }
  return () => {
    if (pulls.get(name) === pull) pulls.delete(name);
  };
}

export function startDrawerPull(name: DrawerName): void {
  const pull = pulls.get(name);
  waiting = pull ? null : { name, translationX: 0 };
  pull?.start();
  if (name === 'mail') openMailDrawer(false);
  else openDrawer(name);
}

export function moveDrawerPull(name: DrawerName, translationX: number): void {
  if (waiting?.name === name) waiting.translationX = translationX;
  pulls.get(name)?.move(translationX);
}

export function endDrawerPull(name: DrawerName, translationX: number, velocityX: number, success: boolean): void {
  if (waiting?.name === name) waiting = { name, translationX, released: { velocityX, success } };
  pulls.get(name)?.end(translationX, velocityX, success);
}
