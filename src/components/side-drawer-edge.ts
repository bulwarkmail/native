import React from 'react';
import type { GestureType } from 'react-native-gesture-handler';

export const SideDrawerPullGestureContext = React.createContext<GestureType | null>(null);
