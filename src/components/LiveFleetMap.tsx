import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMapView,
  Pin,
  useAdvancedMarkerRef,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { HeatmapLayer } from '@deck.gl/aggregation-layers';
import { Activity, AlertTriangle, Compass, Store } from 'lucide-react';
import {
  Delivery,
  Merchant,
  RiderProfile,
  SpeedReadingInterval,
  TrafficSpeedCategory,
} from '../types';
import { HeatmapPoint } from '../utils/demandHeatmap';
import {
  SERVICE_CATEGORY_LABELS,
  STATUS_LABELS,
  formatCurrency,
} from '../utils/tariffs';
import { useTheme } from '../utils/theme';
import { MotoTricolorBadge, TRICOLOR_MOTO_PALETTE } from './MotoBrandMark';

export const MapsConfiguredContext = createContext<boolean>(false);

interface MapCameraControllerProps {
  center: { lat: number; lng: number };
  zoom: number;
  focusTrigger?: number;
}

const MapCameraController: React.FC<MapCameraControllerProps> = ({
  center,
  zoom,
  focusTrigger = 0,
}) => {
  const map = useMap();
  const prevTriggerRef = useRef<number>(focusTrigger);
  const prevCenterKeyRef = useRef<string>('');

  useEffect(() => {
    if (!map) return;
    const key = `${center.lat.toFixed(4)}_${center.lng.toFixed(4)}_${zoom}`;
    if (
      focusTrigger !== prevTriggerRef.current ||
      (prevCenterKeyRef.current && prevCenterKeyRef.current !== key)
    ) {
      map.panTo(center);
      map.setZoom(zoom);
      prevTriggerRef.current = focusTrigger;
    }
    prevCenterKeyRef.current = key;
  }, [map, center, zoom, focusTrigger]);

  return null;
};

interface TrackedRiderCameraFollowerProps {
  rider?: RiderProfile | null;
  followEnabled: boolean;
  focusTrigger: number;
}

const TrackedRiderCameraFollower: React.FC<TrackedRiderCameraFollowerProps> = ({
  rider,
  followEnabled,
  focusTrigger,
}) => {
  const map = useMap();
  const prevTriggerRef = useRef(focusTrigger);
  const prevCoordKeyRef = useRef('');

  useEffect(() => {
    if (!map || !rider) return;
    if (!Number.isFinite(rider.lat) || !Number.isFinite(rider.lng)) return;

    const triggerChanged = focusTrigger !== prevTriggerRef.current;
    const coordKey = `${rider.uid}_${rider.lat.toFixed(5)}_${rider.lng.toFixed(5)}`;
    const coordChanged = coordKey !== prevCoordKeyRef.current;

    if (triggerChanged) {
      map.panTo({ lat: rider.lat, lng: rider.lng });
      const curZoom = map.getZoom() ?? 13;
      if (curZoom < 15) {
        map.setZoom(15);
      }
      prevTriggerRef.current = focusTrigger;
      prevCoordKeyRef.current = coordKey;
      return;
    }

    if (followEnabled && coordChanged) {
      map.panTo({ lat: rider.lat, lng: rider.lng });
      prevCoordKeyRef.current = coordKey;
    }
  }, [map, rider, followEnabled, focusTrigger]);

  return null;
};

interface TricolorTrailItem {
  riderUid: string;
  path: Array<{ lat: number; lng: number }>;
  isFocused: boolean;
}

interface TricolorActiveLeg {
  id: string;
  status: string;
  riderLat: number;
  riderLng: number;
  pickupLat: number;
  pickupLng: number;
  dropoffLat: number;
  dropoffLng: number;
  isFocused: boolean;
}

interface TricolorTrackingOverlayProps {
  visible: boolean;
  trails: TricolorTrailItem[];
  activeLegs: TricolorActiveLeg[];
}

const TricolorTrackingOverlay: React.FC<TricolorTrackingOverlayProps> = ({
  visible,
  trails,
  activeLegs,
}) => {
  const map = useMap();
  const mapsLib = useMapsLibrary('maps');
  const linesRef = useRef<google.maps.Polyline[]>([]);

  useEffect(() => {
    linesRef.current.forEach((line) => line.setMap(null));
    linesRef.current = [];

    if (
      !map ||
      !mapsLib ||
      !visible ||
      typeof google === 'undefined' ||
      !google.maps?.SymbolPath
    ) {
      return;
    }

    const created: google.maps.Polyline[] = [];

    const addTricolorRibbon = (
      path: Array<{ lat: number; lng: number }>,
      focused: boolean,
      primaryAccent: 'blue_first' | 'red_first',
      withEndArrow: boolean
    ) => {
      if (path.length < 2) return;
      const casingWeight = focused ? 8 : 6.5;
      const stripeWeight = focused ? 4.5 : 3.5;

      // 1) Negro base casing (#0F172A)
      created.push(
        new google.maps.Polyline({
          path,
          geodesic: true,
          strokeColor: TRICOLOR_MOTO_PALETTE.black,
          strokeOpacity: focused ? 0.94 : 0.78,
          strokeWeight: casingWeight,
          clickable: false,
          zIndex: focused ? 14 : 11,
          map,
        })
      );

      const firstColor =
        primaryAccent === 'blue_first'
          ? TRICOLOR_MOTO_PALETTE.blue
          : TRICOLOR_MOTO_PALETTE.red;
      const secondColor =
        primaryAccent === 'blue_first'
          ? TRICOLOR_MOTO_PALETTE.red
          : TRICOLOR_MOTO_PALETTE.blue;

      // 2) Azul & Rojo alternating stripes
      const icons: google.maps.IconSequence[] = [
        {
          icon: {
            path: 'M 0,-1 0,1',
            strokeOpacity: 1,
            strokeColor: firstColor,
            strokeWeight: stripeWeight,
            scale: 2.6,
          },
          offset: '0px',
          repeat: '24px',
        },
        {
          icon: {
            path: 'M 0,-1 0,1',
            strokeOpacity: 1,
            strokeColor: secondColor,
            strokeWeight: stripeWeight,
            scale: 2.6,
          },
          offset: '12px',
          repeat: '24px',
        },
      ];

      if (withEndArrow) {
        icons.push({
          icon: {
            path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
            scale: focused ? 3.8 : 3.2,
            fillColor: secondColor,
            fillOpacity: 1,
            strokeColor: TRICOLOR_MOTO_PALETTE.black,
            strokeWeight: 1.4,
          },
          offset: '100%',
        });
      }

      created.push(
        new google.maps.Polyline({
          path,
          geodesic: true,
          strokeOpacity: 0,
          icons,
          clickable: false,
          zIndex: focused ? 16 : 13,
          map,
        })
      );
    };

    trails.forEach((trail) => {
      addTricolorRibbon(trail.path, trail.isFocused, 'blue_first', true);
    });

    activeLegs.forEach((leg) => {
      if (leg.status === 'picked_up') {
        addTricolorRibbon(
          [
            { lat: leg.riderLat, lng: leg.riderLng },
            { lat: leg.dropoffLat, lng: leg.dropoffLng },
          ],
          leg.isFocused,
          'red_first',
          true
        );
      } else {
        addTricolorRibbon(
          [
            { lat: leg.riderLat, lng: leg.riderLng },
            { lat: leg.pickupLat, lng: leg.pickupLng },
          ],
          leg.isFocused,
          'blue_first',
          true
        );
      }
    });

    linesRef.current = created;

    return () => {
      created.forEach((line) => line.setMap(null));
      linesRef.current = [];
    };
  }, [map, mapsLib, visible, trails, activeLegs]);

  return null;
};

interface TrafficLayerOverlayProps {
  visible: boolean;
}

const TrafficLayerOverlay: React.FC<TrafficLayerOverlayProps> = ({
  visible,
}) => {
  const map = useMap();
  const mapsLib = useMapsLibrary('maps');
  const trafficLayerRef = useRef<google.maps.TrafficLayer | null>(null);

  useEffect(() => {
    if (!map || !mapsLib) return;

    if (!trafficLayerRef.current) {
      trafficLayerRef.current = new mapsLib.TrafficLayer({
        autoRefresh: true,
      });
    }

    trafficLayerRef.current.setMap(visible ? map : null);
  }, [map, mapsLib, visible]);

  useEffect(() => {
    return () => {
      if (trafficLayerRef.current) {
        trafficLayerRef.current.setMap(null);
        trafficLayerRef.current = null;
      }
    };
  }, []);

  return null;
};

export interface MerchantCoverageCirclesOverlayProps {
  merchants: Merchant[];
  radiusKm?: number;
  visible?: boolean;
  highlightOutOfCoverage?: boolean;
}

export const MerchantCoverageCirclesOverlay: React.FC<
  MerchantCoverageCirclesOverlayProps
> = ({
  merchants,
  radiusKm = 5,
  visible = true,
  highlightOutOfCoverage = false,
}) => {
  const map = useMap();
  const mapsLib = useMapsLibrary('maps');
  const circlesRef = useRef<google.maps.Circle[]>([]);

  useEffect(() => {
    circlesRef.current.forEach((circle) => circle.setMap(null));
    circlesRef.current = [];

    if (!map || !mapsLib || !visible || merchants.length === 0) {
      return;
    }

    const safeRadiusMeters = Math.max(250, radiusKm * 1000);
    const created: google.maps.Circle[] = [];

    merchants
      .filter(
        (m) =>
          m.active &&
          Number.isFinite(m.lat) &&
          Number.isFinite(m.lng) &&
          Math.abs(m.lat) <= 90 &&
          Math.abs(m.lng) <= 180
      )
      .forEach((merchant) => {
        created.push(
          new mapsLib.Circle({
            map,
            center: { lat: merchant.lat, lng: merchant.lng },
            radius: safeRadiusMeters,
            strokeColor: highlightOutOfCoverage ? '#D97706' : '#059669',
            strokeOpacity: highlightOutOfCoverage ? 0.85 : 0.72,
            strokeWeight: highlightOutOfCoverage ? 2 : 1.75,
            fillColor: highlightOutOfCoverage ? '#F59E0B' : '#10B981',
            fillOpacity: highlightOutOfCoverage ? 0.08 : 0.1,
            clickable: false,
            zIndex: 4,
          })
        );
      });

    circlesRef.current = created;

    return () => {
      created.forEach((circle) => circle.setMap(null));
      circlesRef.current = [];
    };
  }, [map, mapsLib, merchants, radiusKm, visible, highlightOutOfCoverage]);

  return null;
};

function getTrafficSpeedStroke(
  speed: TrafficSpeedCategory | undefined,
  fallbackColor: string
): { color: string; zIndex: number } {
  switch (speed) {
    case 'NORMAL':
      return { color: '#16A34A', zIndex: 12 };
    case 'SLOW':
      return { color: '#F59E0B', zIndex: 14 };
    case 'TRAFFIC_JAM':
      return { color: '#DC2626', zIndex: 16 };
    default:
      return { color: fallbackColor, zIndex: 11 };
  }
}

interface PolylineOverlayProps {
  encodedPolyline: string;
  strokeColor?: string;
  trafficIntervals?: SpeedReadingInterval[];
}

const PolylineOverlay: React.FC<PolylineOverlayProps> = ({
  encodedPolyline,
  strokeColor = '#EA580C',
  trafficIntervals = [],
}) => {
  const map = useMap();
  const geometryLib = useMapsLibrary('geometry');
  const polylinesRef = useRef<google.maps.Polyline[]>([]);
  const lastFittedPolylineRef = useRef<string>('');

  useEffect(() => {
    polylinesRef.current.forEach((line) => line.setMap(null));
    polylinesRef.current = [];

    if (!map || !geometryLib || !encodedPolyline) {
      lastFittedPolylineRef.current = '';
      return;
    }

    try {
      const path = geometryLib.encoding.decodePath(encodedPolyline);
      const created: google.maps.Polyline[] = [];

      if (path.length > 1 && trafficIntervals.length > 0) {
        // Subtle base casing under speed-colored segments for crisp legibility
        created.push(
          new google.maps.Polyline({
            path,
            geodesic: true,
            strokeColor: '#0F172A',
            strokeOpacity: 0.42,
            strokeWeight: 8,
            zIndex: 10,
            map,
          })
        );

        let drewSegment = false;
        trafficIntervals.forEach((interval) => {
          const start = Math.max(0, interval.startPolylinePointIndex ?? 0);
          const end = Math.min(
            path.length - 1,
            interval.endPolylinePointIndex ?? path.length - 1
          );
          if (end <= start) return;
          const segmentPath = path.slice(start, end + 1);
          if (segmentPath.length < 2) return;

          const style = getTrafficSpeedStroke(interval.speed, strokeColor);
          created.push(
            new google.maps.Polyline({
              path: segmentPath,
              geodesic: true,
              strokeColor: style.color,
              strokeOpacity: 0.96,
              strokeWeight: 5.5,
              zIndex: style.zIndex,
              map,
            })
          );
          drewSegment = true;
        });

        if (!drewSegment) {
          created.push(
            new google.maps.Polyline({
              path,
              geodesic: true,
              strokeColor,
              strokeOpacity: 0.92,
              strokeWeight: 5,
              zIndex: 12,
              map,
            })
          );
        }
      } else {
        created.push(
          new google.maps.Polyline({
            path,
            geodesic: true,
            strokeColor,
            strokeOpacity: 0.92,
            strokeWeight: 5,
            zIndex: 12,
            map,
          })
        );
      }

      polylinesRef.current = created;

      if (path.length > 0 && lastFittedPolylineRef.current !== encodedPolyline) {
        const bounds = new google.maps.LatLngBounds();
        path.forEach((pt) => bounds.extend(pt));
        map.fitBounds(bounds, { top: 56, right: 48, bottom: 48, left: 48 });
        lastFittedPolylineRef.current = encodedPolyline;
      }
    } catch (err) {
      console.error('Error decoding route polyline:', err);
    }

    return () => {
      polylinesRef.current.forEach((line) => line.setMap(null));
      polylinesRef.current = [];
    };
  }, [map, geometryLib, encodedPolyline, strokeColor, trafficIntervals]);

  return null;
};

interface DemandHeatmapOverlayProps {
  points: HeatmapPoint[];
  radiusPixels: number;
  visible: boolean;
}

const HEATMAP_COLOR_RANGE: Array<[number, number, number, number]> = [
  [254, 240, 138, 120],
  [253, 186, 116, 175],
  [249, 115, 22, 210],
  [234, 88, 12, 230],
  [220, 38, 38, 245],
  [153, 27, 27, 255],
];

function supportsWebGL2Context(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    return Boolean(canvas.getContext('webgl2'));
  } catch {
    return false;
  }
}

const DemandHeatmapOverlay: React.FC<DemandHeatmapOverlayProps> = ({
  points,
  radiusPixels,
  visible,
}) => {
  const map = useMap();
  const [webglReady] = useState<boolean>(() => supportsWebGL2Context());
  const [deckFailed, setDeckFailed] = useState(false);
  const [renderingReady, setRenderingReady] = useState(false);
  const deckRef = useRef<GoogleMapsOverlay | null>(null);
  const deckLayersRef = useRef<HeatmapLayer<HeatmapPoint>[]>([]);
  const fallbackCirclesRef = useRef<google.maps.Circle[]>([]);

  // Wait until Google Maps resolves RenderingType (RASTER/VECTOR) before
  // attaching GoogleMapsOverlay so @deck.gl/google-maps never registers a
  // dangling renderingtype_changed listener that fires after setMap(null).
  useEffect(() => {
    if (!map) {
      setRenderingReady(false);
      return;
    }

    const isInitialized = () => {
      try {
        return (
          map.getRenderingType() !== google.maps.RenderingType.UNINITIALIZED
        );
      } catch {
        return true;
      }
    };

    if (isInitialized()) {
      setRenderingReady(true);
      return;
    }

    setRenderingReady(false);
    const listener = map.addListener('renderingtype_changed', () => {
      if (isInitialized()) {
        setRenderingReady(true);
      }
    });

    return () => {
      listener.remove();
    };
  }, [map]);

  const shouldUseDeck = visible && points.length > 0 && webglReady && !deckFailed;

  const deckLayers = useMemo(() => {
    if (!shouldUseDeck) {
      return [];
    }
    return [
      new HeatmapLayer<HeatmapPoint>({
        id: 'moto-mando-demand-heatmap',
        data: points,
        getPosition: (d) => [d.lng, d.lat],
        getWeight: (d) => d.weight,
        radiusPixels,
        intensity: 1.35,
        threshold: 0.04,
        opacity: 0.78,
        colorRange: HEATMAP_COLOR_RANGE,
      }),
    ];
  }, [shouldUseDeck, points, radiusPixels]);

  deckLayersRef.current = deckLayers;

  // Deck.gl GoogleMapsOverlay lifecycle (WebGL2 browsers, attached only when active)
  useEffect(() => {
    if (!map || !renderingReady || !shouldUseDeck) return;

    let cancelled = false;
    let overlay: GoogleMapsOverlay | null = null;

    const attachTimer = window.setTimeout(() => {
      if (cancelled) return;
      try {
        const instance = new GoogleMapsOverlay({
          interleaved: false,
          layers: deckLayersRef.current,
        });

        // Guard against Google Maps OverlayView.onAdd firing asynchronously
        // after setMap(null) sets _map = null.
        const guarded = instance as unknown as {
          _map: google.maps.Map | null;
          _overlay: google.maps.OverlayView | null;
          _positioningOverlay: google.maps.OverlayView | null;
          _onAdd?: () => void;
          _onAddVectorOverlay?: (interleaved: boolean) => void;
        };

        if (typeof guarded._onAdd === 'function') {
          const origOnAdd = guarded._onAdd.bind(instance);
          guarded._onAdd = () => {
            if (cancelled || !guarded._map || !guarded._overlay) return;
            try {
              origOnAdd();
            } catch (err) {
              console.warn('Deck.gl Heatmap _onAdd failed, using vector fallback:', err);
              setDeckFailed(true);
            }
          };
        }

        if (typeof guarded._onAddVectorOverlay === 'function') {
          const origOnAddVec = guarded._onAddVectorOverlay.bind(instance);
          guarded._onAddVectorOverlay = (interleaved: boolean) => {
            if (cancelled || !guarded._map || !guarded._positioningOverlay) return;
            try {
              origOnAddVec(interleaved);
            } catch (err) {
              console.warn('Deck.gl Heatmap vector overlay failed, using fallback:', err);
              setDeckFailed(true);
            }
          };
        }

        instance.setMap(map);
        overlay = instance;
        deckRef.current = instance;
      } catch (err) {
        console.warn('Deck.gl Heatmap fallback activated:', err);
        setDeckFailed(true);
      }
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(attachTimer);
      if (overlay) {
        try {
          const internal = overlay as unknown as {
            _overlay: google.maps.OverlayView | null;
            _positioningOverlay: google.maps.OverlayView | null;
          };
          if (internal._overlay) {
            internal._overlay.onAdd = () => {};
            internal._overlay.draw = () => {};
          }
          if (internal._positioningOverlay) {
            internal._positioningOverlay.onAdd = () => {};
            internal._positioningOverlay.draw = () => {};
          }
          overlay.setMap(null);
          overlay.finalize();
        } catch {
          // Ignore cleanup errors on unmount
        }
      }
      deckRef.current = null;
    };
  }, [map, renderingReady, shouldUseDeck]);

  useEffect(() => {
    if (!deckRef.current || !shouldUseDeck) return;
    try {
      deckRef.current.setProps({ layers: deckLayers });
    } catch (err) {
      console.warn('Deck.gl Heatmap layer update failed, using vector fallback:', err);
      setDeckFailed(true);
    }
  }, [deckLayers, shouldUseDeck]);

  // Native Google Maps weighted radial fallback when WebGL2 is unavailable
  useEffect(() => {
    fallbackCirclesRef.current.forEach((circle) => circle.setMap(null));
    fallbackCirclesRef.current = [];

    const useFallback = !webglReady || deckFailed;
    if (!map || !useFallback || !visible || points.length === 0) return;

    const baseRadiusMeters = Math.max(280, radiusPixels * 12);
    const created: google.maps.Circle[] = [];

    points.forEach((pt) => {
      const intensityRatio = Math.min(1, pt.weight / 3.2);
      const fillColor =
        intensityRatio >= 0.75
          ? '#DC2626'
          : intensityRatio >= 0.45
          ? '#EA580C'
          : '#F59E0B';

      created.push(
        new google.maps.Circle({
          map,
          center: { lat: pt.lat, lng: pt.lng },
          radius: baseRadiusMeters * (0.75 + intensityRatio * 0.5),
          strokeOpacity: 0,
          fillColor,
          fillOpacity: 0.16 + intensityRatio * 0.14,
          clickable: false,
          zIndex: 5,
        })
      );
      created.push(
        new google.maps.Circle({
          map,
          center: { lat: pt.lat, lng: pt.lng },
          radius: baseRadiusMeters * 0.42,
          strokeOpacity: 0,
          fillColor,
          fillOpacity: 0.24 + intensityRatio * 0.18,
          clickable: false,
          zIndex: 6,
        })
      );
    });

    fallbackCirclesRef.current = created;

    return () => {
      created.forEach((c) => c.setMap(null));
      fallbackCirclesRef.current = [];
    };
  }, [map, webglReady, deckFailed, visible, points, radiusPixels]);

  return null;
};

interface RiderMarkerItemProps {
  rider: RiderProfile;
  isCurrentUser: boolean;
  isTracked?: boolean;
  tricolorMode?: boolean;
}

const RiderMarkerItem: React.FC<RiderMarkerItemProps> = ({
  rider,
  isCurrentUser,
  isTracked = false,
  tricolorMode = true,
}) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [open, setOpen] = useState(false);

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: rider.lat, lng: rider.lng }}
        onClick={() => setOpen(true)}
        title={`${rider.motoName} (${rider.displayName})`}
        zIndex={isTracked ? 55 : isCurrentUser ? 50 : 30}
      >
        {tricolorMode ? (
          <div className="relative flex flex-col items-center cursor-pointer select-none">
            {(isTracked || rider.status === 'on_route') && (
              <span
                aria-hidden="true"
                className="absolute -inset-1.5 rounded-2xl animate-ping opacity-35"
                style={{
                  background: `linear-gradient(135deg, ${TRICOLOR_MOTO_PALETTE.blue}, ${TRICOLOR_MOTO_PALETTE.red})`,
                }}
              />
            )}
            <div
              className="relative flex items-center gap-1.5 pl-1.5 pr-2.5 py-1 rounded-xl text-white text-xs font-semibold shadow-lg overflow-hidden"
              style={{
                backgroundColor: TRICOLOR_MOTO_PALETTE.black,
                borderTop: `2.5px solid ${TRICOLOR_MOTO_PALETTE.blue}`,
                borderBottom: `2.5px solid ${TRICOLOR_MOTO_PALETTE.red}`,
                borderLeft: '1.5px solid rgba(255,255,255,0.85)',
                borderRight: '1.5px solid rgba(255,255,255,0.85)',
              }}
            >
              <MotoTricolorBadge size={22} headingDeg={rider.heading || 0} className="shrink-0" />
              <div className="flex flex-col leading-tight">
                <div className="flex items-center gap-1">
                  <span className="font-display whitespace-nowrap text-[11px] font-bold">
                    {rider.motoName}
                  </span>
                  {isTracked && (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: TRICOLOR_MOTO_PALETTE.red }}
                    />
                  )}
                </div>
                <div className="flex items-center gap-1 font-mono tabular-nums text-[9px] text-sky-200">
                  <span>{Math.round(rider.speedKmh)} km/h</span>
                  <span aria-hidden="true">·</span>
                  <span>{rider.status === 'on_route' ? 'EN RUTA' : 'LISTA'}</span>
                </div>
              </div>
            </div>
            <div
              aria-hidden="true"
              className="w-2.5 h-2.5 -mt-1 rotate-45 border-r border-b border-white/80"
              style={{ backgroundColor: TRICOLOR_MOTO_PALETTE.red }}
            />
          </div>
        ) : (
          <div
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-white text-xs font-semibold shadow-md border border-white/80 cursor-pointer"
            style={{ backgroundColor: rider.motoColor || '#EA580C' }}
          >
            <span className="font-display whitespace-nowrap">{rider.motoName}</span>
            <span className="font-mono tabular-nums text-[10px] opacity-90">
              {Math.round(rider.speedKmh)} km/h
            </span>
          </div>
        )}
      </AdvancedMarker>

      {open && marker && (
        <InfoWindow anchor={marker} onCloseClick={() => setOpen(false)} maxWidth={255}>
          <div className="p-1 space-y-1.5 text-slate-900 keep-light">
            <div className="flex items-center gap-2">
              {tricolorMode && (
                <MotoTricolorBadge size={24} headingDeg={rider.heading || 0} className="shrink-0" />
              )}
              <div>
                <div className="font-display font-bold text-sm">{rider.motoName}</div>
                <div className="text-[11px] text-slate-600">
                  {rider.displayName} · {rider.motoModel}
                </div>
              </div>
            </div>
            <div className="text-xs font-mono tabular-nums text-slate-600">
              Placa: {rider.motoPlate} · {Math.round(rider.speedKmh)} km/h · Rumbo {Math.round(rider.heading || 0)}°
            </div>
            <div className="text-[11px] text-slate-500 flex items-center justify-between gap-2">
              <span>{rider.departmentName}</span>
              <span className="font-semibold text-slate-800">★ {rider.rating.toFixed(1)}</span>
            </div>
            {tricolorMode && (
              <div className="pt-1 border-t border-slate-200 flex items-center gap-1.5 text-[10px] font-semibold text-slate-700">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: TRICOLOR_MOTO_PALETTE.black }} />
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: TRICOLOR_MOTO_PALETTE.blue }} />
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: TRICOLOR_MOTO_PALETTE.red }} />
                <span>Rastreo Tricolor en Vivo</span>
              </div>
            )}
          </div>
        </InfoWindow>
      )}
    </>
  );
};

interface MerchantMarkerItemProps {
  merchant: Merchant;
}

const MerchantMarkerItem: React.FC<MerchantMarkerItemProps> = ({ merchant }) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [open, setOpen] = useState(false);

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: merchant.lat, lng: merchant.lng }}
        onClick={() => setOpen(true)}
        title={`Comercio: ${merchant.name}`}
        zIndex={15}
      >
        <div className="px-2 py-1 rounded-md bg-white border border-slate-300 shadow-sm text-[11px] font-semibold text-slate-800 whitespace-nowrap cursor-pointer">
          {merchant.name}
        </div>
      </AdvancedMarker>
      {open && marker && (
        <InfoWindow anchor={marker} onCloseClick={() => setOpen(false)} maxWidth={230}>
          <div className="p-1 space-y-1 text-slate-900 keep-light">
            <div className="font-display font-bold text-xs">{merchant.name}</div>
            <div className="text-[11px] text-slate-600">
              {merchant.category} · {merchant.departmentName}
            </div>
            <div className="text-[11px] text-slate-500">{merchant.address}</div>
          </div>
        </InfoWindow>
      )}
    </>
  );
};

interface StopMarkerItemProps {
  delivery: Delivery;
  index: number;
  currency: string;
  onSelectDelivery?: (delivery: Delivery) => void;
}

const StopMarkerItem: React.FC<StopMarkerItemProps> = ({
  delivery,
  index,
  currency,
  onSelectDelivery,
}) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [open, setOpen] = useState(false);

  const isUrgent = delivery.isUrgent;
  const isOutOfCoverage = Boolean(delivery.outsideMerchantCoverage);
  const pinBg =
    delivery.status === 'delivered'
      ? '#16A34A'
      : isOutOfCoverage
      ? '#D97706'
      : isUrgent
      ? '#DC2626'
      : delivery.serviceCategory === 'comercio'
      ? '#0284C7'
      : '#0F172A';

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: delivery.dropoffLat, lng: delivery.dropoffLng }}
        onClick={() => {
          setOpen(true);
          onSelectDelivery?.(delivery);
        }}
        title={`Parada #${index + 1}: ${delivery.title}${
          isOutOfCoverage ? ' (Fuera de radio 5 km)' : ''
        }`}
        zIndex={isOutOfCoverage ? 45 : isUrgent ? 40 : 20}
      >
        <Pin
          background={pinBg}
          borderColor={isOutOfCoverage ? '#FEF3C7' : '#FFFFFF'}
          glyphColor="#FFFFFF"
          glyphText={String(index + 1)}
          scale={1.1}
        />
      </AdvancedMarker>

      {open && marker && (
        <InfoWindow anchor={marker} onCloseClick={() => setOpen(false)} maxWidth={270}>
          <div className="p-1 space-y-1 text-slate-900 keep-light">
            <div className="flex items-center justify-between gap-2">
              <span className="font-display font-bold text-sm">
                Parada #{index + 1} · {delivery.title}
              </span>
            </div>
            {isOutOfCoverage && (
              <div className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-[10px] font-bold text-amber-900">
                <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                <span>
                  Fuera de radio {delivery.coverageRadiusKm || 5} km
                  {typeof delivery.nearestMerchantDistanceKm === 'number'
                    ? ` (${delivery.nearestMerchantDistanceKm.toFixed(1)} km)`
                    : ''}
                </span>
              </div>
            )}
            <div className="text-[11px] font-semibold text-orange-700">
              {SERVICE_CATEGORY_LABELS[delivery.serviceCategory || 'delivery']}
              {delivery.merchantName ? ` · ${delivery.merchantName}` : ''}
            </div>
            <div className="text-xs text-slate-600">{delivery.dropoffAddress}</div>
            <div className="text-xs text-slate-500">
              Estado: {STATUS_LABELS[delivery.status]} ·{' '}
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {formatCurrency(delivery.totalFare, currency)}
              </span>
            </div>
          </div>
        </InfoWindow>
      )}
    </>
  );
};

export interface TrafficSummaryBadge {
  durationSeconds?: number;
  staticDurationSeconds?: number;
  trafficDelaySeconds?: number;
  slowSegments?: number;
  jamSegments?: number;
}

interface LiveFleetMapProps {
  riders: RiderProfile[];
  deliveries: Delivery[];
  merchants?: Merchant[];
  currentRiderUid?: string;
  trackedRiderUid?: string;
  followTrackedRider?: boolean;
  riderFollowTrigger?: number;
  tricolorTrackingMode?: boolean;
  defaultTricolorTracking?: boolean;
  onToggleTricolorTracking?: (next: boolean) => void;
  showTricolorControl?: boolean;
  encodedPolyline?: string;
  trafficIntervals?: SpeedReadingInterval[];
  trafficSummary?: TrafficSummaryBadge | null;
  defaultShowTraffic?: boolean;
  showTraffic?: boolean;
  onToggleTraffic?: (next: boolean) => void;
  showTrafficControl?: boolean;
  showMerchantCoverage?: boolean;
  defaultShowMerchantCoverage?: boolean;
  onToggleMerchantCoverage?: (next: boolean) => void;
  showMerchantCoverageControl?: boolean;
  coverageRadiusKm?: number;
  highlightOutOfCoverage?: boolean;
  draftPickupCoords?: { lat: number; lng: number } | null;
  draftDropoffCoords?: { lat: number; lng: number } | null;
  heatmapPoints?: HeatmapPoint[];
  showHeatmap?: boolean;
  heatmapRadius?: number;
  center?: { lat: number; lng: number };
  zoom?: number;
  focusTrigger?: number;
  currency?: string;
  onSelectDelivery?: (delivery: Delivery) => void;
  className?: string;
}

export const LiveFleetMap: React.FC<LiveFleetMapProps> = ({
  riders,
  deliveries,
  merchants = [],
  currentRiderUid,
  trackedRiderUid,
  followTrackedRider = false,
  riderFollowTrigger = 0,
  tricolorTrackingMode,
  defaultTricolorTracking = true,
  onToggleTricolorTracking,
  showTricolorControl = true,
  encodedPolyline = '',
  trafficIntervals = [],
  trafficSummary = null,
  defaultShowTraffic = true,
  showTraffic,
  onToggleTraffic,
  showTrafficControl = true,
  showMerchantCoverage,
  defaultShowMerchantCoverage = false,
  onToggleMerchantCoverage,
  showMerchantCoverageControl = false,
  coverageRadiusKm = 5,
  highlightOutOfCoverage = false,
  draftPickupCoords = null,
  draftDropoffCoords = null,
  heatmapPoints = [],
  showHeatmap = false,
  heatmapRadius = 55,
  center = { lat: 12.1364, lng: -86.2514 },
  zoom = 13,
  focusTrigger = 0,
  currency = 'NIO',
  onSelectDelivery,
  className = 'h-[440px]',
}) => {
  const mapsConfigured = useContext(MapsConfiguredContext);
  const { theme } = useTheme();
  const [internalShowTraffic, setInternalShowTraffic] =
    useState<boolean>(defaultShowTraffic);
  const [internalShowCoverage, setInternalShowCoverage] = useState<boolean>(
    defaultShowMerchantCoverage
  );
  const [internalTricolor, setInternalTricolor] = useState<boolean>(
    defaultTricolorTracking
  );

  const riderTrailBufferRef = useRef<
    Record<string, Array<{ lat: number; lng: number }>>
  >({});
  const [tricolorTrails, setTricolorTrails] = useState<TricolorTrailItem[]>([]);

  const trafficVisible =
    typeof showTraffic === 'boolean' ? showTraffic : internalShowTraffic;
  const coverageVisible =
    typeof showMerchantCoverage === 'boolean'
      ? showMerchantCoverage
      : internalShowCoverage;
  const tricolorVisible =
    typeof tricolorTrackingMode === 'boolean'
      ? tricolorTrackingMode
      : internalTricolor;

  const handleToggleTraffic = () => {
    const next = !trafficVisible;
    if (typeof showTraffic !== 'boolean') {
      setInternalShowTraffic(next);
    }
    onToggleTraffic?.(next);
  };

  const handleToggleCoverage = () => {
    const next = !coverageVisible;
    if (typeof showMerchantCoverage !== 'boolean') {
      setInternalShowCoverage(next);
    }
    onToggleMerchantCoverage?.(next);
  };

  const handleToggleTricolor = () => {
    const next = !tricolorVisible;
    if (typeof tricolorTrackingMode !== 'boolean') {
      setInternalTricolor(next);
    }
    onToggleTricolorTracking?.(next);
  };

  const activeRiders = useMemo(
    () => riders.filter((r) => r.status !== 'offline'),
    [riders]
  );

  const activeDeliveries = useMemo(
    () =>
      deliveries.filter(
        (d) => d.status !== 'cancelled' && d.status !== 'delivered'
      ),
    [deliveries]
  );
  const activeMerchants = useMemo(
    () => merchants.filter((m) => m.active),
    [merchants]
  );

  const trackedRider = useMemo(
    () =>
      trackedRiderUid
        ? activeRiders.find((r) => r.uid === trackedRiderUid) || null
        : null,
    [activeRiders, trackedRiderUid]
  );

  // Accumulate live GPS breadcrumb trails per active rider for Tricolor rendering
  useEffect(() => {
    let changed = false;
    const buffer = riderTrailBufferRef.current;

    activeRiders.forEach((rider) => {
      if (!Number.isFinite(rider.lat) || !Number.isFinite(rider.lng)) return;
      const prev = buffer[rider.uid] || [];
      const last = prev[prev.length - 1];
      if (!last) {
        buffer[rider.uid] = [{ lat: rider.lat, lng: rider.lng }];
        changed = true;
      } else if (
        Math.abs(last.lat - rider.lat) >= 0.00012 ||
        Math.abs(last.lng - rider.lng) >= 0.00012
      ) {
        buffer[rider.uid] = [...prev, { lat: rider.lat, lng: rider.lng }].slice(-60);
        changed = true;
      }
    });

    if (changed || tricolorTrails.length === 0) {
      const targetRiders = trackedRiderUid
        ? activeRiders.filter((r) => r.uid === trackedRiderUid)
        : activeRiders;
      setTricolorTrails(
        targetRiders
          .map((r) => ({
            riderUid: r.uid,
            path: buffer[r.uid] || [],
            isFocused: Boolean(
              trackedRiderUid ? r.uid === trackedRiderUid : r.uid === currentRiderUid
            ),
          }))
          .filter((item) => item.path.length >= 2)
      );
    }
  }, [activeRiders, trackedRiderUid, currentRiderUid, tricolorTrails.length]);

  const tricolorActiveLegs = useMemo<TricolorActiveLeg[]>(() => {
    const legs: TricolorActiveLeg[] = [];
    activeDeliveries.forEach((del) => {
      if (!del.assignedRiderUid) return;
      if (trackedRiderUid && del.assignedRiderUid !== trackedRiderUid) return;
      const rider = activeRiders.find((r) => r.uid === del.assignedRiderUid);
      if (!rider) return;
      if (!['assigned', 'en_route', 'picked_up'].includes(del.status)) return;
      legs.push({
        id: del.id,
        status: del.status,
        riderLat: rider.lat,
        riderLng: rider.lng,
        pickupLat: del.pickupLat,
        pickupLng: del.pickupLng,
        dropoffLat: del.dropoffLat,
        dropoffLng: del.dropoffLng,
        isFocused: Boolean(
          trackedRiderUid
            ? rider.uid === trackedRiderUid
            : rider.uid === currentRiderUid
        ),
      });
    });
    return legs;
  }, [activeDeliveries, activeRiders, trackedRiderUid, currentRiderUid]);

  const hasRouteTraffic = Boolean(encodedPolyline) && trafficIntervals.length > 0;
  const isDarkMap = theme === 'dark';

  if (!mapsConfigured) {
    return (
      <div
        className={`w-full rounded-xl border border-slate-200 bg-slate-100 flex flex-col items-center justify-center p-6 text-center space-y-2 ${className}`}
      >
        <div className="text-sm font-semibold text-slate-800">
          Inicializando Google Maps Platform
        </div>
        <p className="text-xs text-slate-500 max-w-sm">
          Verifica que tu clave de Google Maps Platform esté disponible en el entorno para visualizar el mapa interactivo en tiempo real.
        </p>
      </div>
    );
  }

  return (
    <div
      className={`w-full rounded-2xl overflow-hidden border-2 border-white bg-slate-100 relative shadow-xl shadow-slate-900/10 ring-1 ring-slate-200/80 ${className}`}
    >
      <GoogleMapView
        mapId="DEMO_MAP_ID"
        colorScheme={isDarkMap ? 'DARK' : 'LIGHT'}
        defaultCenter={center}
        defaultZoom={zoom}
        gestureHandling="greedy"
        disableDefaultUI={false}
        mapTypeControl={false}
        streetViewControl={false}
        internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
        style={{ width: '100%', height: '100%' }}
      >
        <MapCameraController
          center={center}
          zoom={zoom}
          focusTrigger={focusTrigger}
        />

        <TrackedRiderCameraFollower
          rider={trackedRider}
          followEnabled={followTrackedRider}
          focusTrigger={riderFollowTrigger}
        />

        <TrafficLayerOverlay visible={trafficVisible} />

        <MerchantCoverageCirclesOverlay
          merchants={activeMerchants}
          radiusKm={coverageRadiusKm}
          visible={coverageVisible}
          highlightOutOfCoverage={highlightOutOfCoverage}
        />

        <TricolorTrackingOverlay
          visible={tricolorVisible}
          trails={tricolorTrails}
          activeLegs={tricolorActiveLegs}
        />

        <DemandHeatmapOverlay
          points={heatmapPoints}
          radiusPixels={heatmapRadius}
          visible={showHeatmap}
        />

        {activeRiders.map((rider) => (
          <RiderMarkerItem
            key={rider.uid}
            rider={rider}
            isCurrentUser={rider.uid === currentRiderUid}
            isTracked={Boolean(trackedRiderUid && rider.uid === trackedRiderUid)}
            tricolorMode={tricolorVisible}
          />
        ))}

        {activeMerchants.map((merchant) => (
          <MerchantMarkerItem key={merchant.id} merchant={merchant} />
        ))}

        {draftPickupCoords && (
          <AdvancedMarker
            position={draftPickupCoords}
            title="Punto de Recogida (Nuevo pedido)"
            zIndex={46}
          >
            <Pin
              background={highlightOutOfCoverage ? '#DC2626' : '#0F172A'}
              borderColor="#FFFFFF"
              glyphColor="#FFFFFF"
              glyphText="A"
              scale={1}
            />
          </AdvancedMarker>
        )}

        {draftDropoffCoords && (
          <AdvancedMarker
            position={draftDropoffCoords}
            title="Punto de Entrega (Nuevo pedido)"
            zIndex={46}
          >
            <Pin
              background={highlightOutOfCoverage ? '#D97706' : '#EA580C'}
              borderColor="#FFFFFF"
              glyphColor="#FFFFFF"
              glyphText="B"
              scale={1}
            />
          </AdvancedMarker>
        )}

        {activeDeliveries.map((delivery, idx) => (
          <StopMarkerItem
            key={delivery.id}
            delivery={delivery}
            index={delivery.stopOrder > 0 ? delivery.stopOrder - 1 : idx}
            currency={currency}
            onSelectDelivery={onSelectDelivery}
          />
        ))}

        {encodedPolyline && (
          <PolylineOverlay
            encodedPolyline={encodedPolyline}
            trafficIntervals={trafficIntervals}
          />
        )}
      </GoogleMapView>

      {(showTricolorControl ||
        showTrafficControl ||
        (showMerchantCoverageControl && activeMerchants.length > 0)) && (
        <div className="absolute top-3 left-3 z-10 flex flex-col items-start gap-1.5 max-w-[calc(100%-5.5rem)]">
          <div className="flex flex-wrap items-center gap-1.5">
            {showTricolorControl && (
              <button
                type="button"
                onClick={handleToggleTricolor}
                aria-pressed={tricolorVisible}
                className={`inline-flex min-h-10 items-center gap-2 px-3 py-2 rounded-xl border shadow-md text-xs sm:text-sm font-bold transition-colors cursor-pointer backdrop-blur-xs ${
                  isDarkMap
                    ? tricolorVisible
                      ? 'bg-slate-900/95 border-sky-500/70 text-white hover:bg-slate-800'
                      : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:bg-slate-800'
                    : tricolorVisible
                    ? 'bg-slate-900 text-white border-slate-900 hover:bg-slate-800'
                    : 'bg-white/90 border-slate-200 text-slate-700 hover:bg-white'
                }`}
              >
                <span className="inline-flex items-center gap-0.5 shrink-0" aria-hidden="true">
                  <span className="w-2 h-2 rounded-full bg-slate-950 ring-1 ring-white/70" />
                  <span className="w-2 h-2 rounded-full bg-sky-500" />
                  <span className="w-2 h-2 rounded-full bg-red-600" />
                </span>
                <Compass className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                <span>
                  {tricolorVisible ? 'Rastreo Tricolor: Activo' : 'Rastreo Tricolor'}
                </span>
              </button>
            )}

            {showTrafficControl && (
              <button
                type="button"
                onClick={handleToggleTraffic}
                aria-pressed={trafficVisible}
                className={`inline-flex min-h-10 items-center gap-2 px-3 py-2 rounded-xl border shadow-md text-xs sm:text-sm font-bold transition-colors cursor-pointer backdrop-blur-xs ${
                  isDarkMap
                    ? trafficVisible
                      ? 'bg-slate-900/95 border-emerald-500/60 text-white hover:bg-slate-800'
                      : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:bg-slate-800'
                    : trafficVisible
                    ? 'bg-white/95 border-emerald-500/60 text-slate-900 hover:bg-white'
                    : 'bg-white/90 border-slate-200 text-slate-600 hover:bg-white'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    trafficVisible ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'
                  }`}
                />
                <Activity className="w-3.5 h-3.5 text-orange-500 shrink-0" />
                <span>
                  {trafficVisible ? 'Tráfico en vivo: Activo' : 'Mostrar tráfico en vivo'}
                </span>
              </button>
            )}

            {showMerchantCoverageControl && activeMerchants.length > 0 && (
              <button
                type="button"
                onClick={handleToggleCoverage}
                aria-pressed={coverageVisible}
                className={`inline-flex min-h-10 items-center gap-1.5 px-3 py-2 rounded-xl border shadow-md text-xs sm:text-sm font-bold transition-colors cursor-pointer backdrop-blur-xs ${
                  isDarkMap
                    ? coverageVisible
                      ? highlightOutOfCoverage
                        ? 'bg-amber-950/90 border-amber-500/70 text-amber-100 hover:bg-amber-900/90'
                        : 'bg-slate-900/95 border-emerald-500/60 text-emerald-200 hover:bg-slate-800'
                      : 'bg-slate-900/90 border-slate-700 text-slate-300 hover:bg-slate-800'
                    : coverageVisible
                    ? highlightOutOfCoverage
                      ? 'bg-amber-50/95 border-amber-400 text-amber-900 hover:bg-amber-50'
                      : 'bg-emerald-50/95 border-emerald-400 text-emerald-900 hover:bg-emerald-50'
                    : 'bg-white/90 border-slate-200 text-slate-600 hover:bg-white'
                }`}
              >
                <Store className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {coverageVisible
                    ? `Radio ${coverageRadiusKm} km: Activo`
                    : `Mostrar radio ${coverageRadiusKm} km`}
                </span>
              </button>
            )}
          </div>

          {tricolorVisible && (
            <div
              className={`pointer-events-none rounded-lg border px-2.5 py-1 shadow-sm text-[10px] backdrop-blur-xs flex flex-wrap items-center gap-2 ${
                isDarkMap
                  ? 'bg-slate-900/92 border-slate-700 text-slate-200'
                  : 'bg-white/95 border-slate-200/90 text-slate-700'
              }`}
            >
              <span className="font-bold">Moto Tricolor:</span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-slate-900 ring-1 ring-slate-400" />
                <span>Negro (Base)</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-sky-600" />
                <span>Azul (Acercamiento)</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-red-600" />
                <span>Rojo (Ruta activa)</span>
              </span>
            </div>
          )}

          {(trafficVisible || hasRouteTraffic) && (
            <div
              className={`pointer-events-none rounded-lg border px-2.5 py-1.5 shadow-sm text-[11px] backdrop-blur-xs space-y-1 ${
                isDarkMap
                  ? 'bg-slate-900/90 border-slate-700 text-slate-200'
                  : 'bg-white/95 border-slate-200/90 text-slate-700'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-emerald-600" />
                  <span>Fluido</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  <span>Moderado</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="w-2 h-2 rounded-full bg-red-600" />
                  <span>Congestión</span>
                </span>
              </div>

              {trafficSummary &&
                (typeof trafficSummary.trafficDelaySeconds === 'number' ||
                  typeof trafficSummary.jamSegments === 'number') && (
                  <div
                    className={`font-mono tabular-nums text-[10px] ${
                      isDarkMap ? 'text-slate-300' : 'text-slate-600'
                    }`}
                  >
                    {trafficSummary.trafficDelaySeconds &&
                    trafficSummary.trafficDelaySeconds >= 60
                      ? `+${Math.round(trafficSummary.trafficDelaySeconds / 60)} min demora por tráfico`
                      : 'Sin demoras críticas en ruta'}
                    {typeof trafficSummary.jamSegments === 'number' &&
                    trafficSummary.jamSegments > 0
                      ? ` · ${trafficSummary.jamSegments} tramos densos`
                      : ''}
                  </div>
                )}
            </div>
          )}
        </div>
      )}

      {showHeatmap && (
        <div
          className={`pointer-events-none absolute bottom-3 left-3 z-10 rounded-lg border backdrop-blur-xs px-3 py-2 shadow-sm text-[11px] space-y-1 ${
            isDarkMap
              ? 'border-slate-700 bg-slate-900/90 text-slate-200'
              : 'border-slate-200/90 bg-white/95 text-slate-700'
          }`}
        >
          <div
            className={`font-semibold ${
              isDarkMap ? 'text-white' : 'text-slate-900'
            }`}
          >
            Intensidad de Demanda ({heatmapPoints.length} pts)
          </div>
          <div className="flex items-center gap-2">
            <span className={isDarkMap ? 'text-slate-400' : 'text-slate-500'}>
              Baja
            </span>
            <div
              className="h-2 w-24 rounded-full"
              style={{
                background:
                  'linear-gradient(90deg, #FEF08A 0%, #FDBA74 28%, #F97316 58%, #DC2626 84%, #991B1B 100%)',
              }}
            />
            <span className="font-semibold text-red-600">Crítica</span>
          </div>
        </div>
      )}
    </div>
  );
};

// --- Modern Autocomplete Hook (Places API New) ---
export function usePlaceAutocomplete(inputString: string) {
  const placesLib = useMapsLibrary('places');
  const sessionTokenRef =
    useRef<google.maps.places.AutocompleteSessionToken | null>(null);
  const [suggestions, setSuggestions] = useState<
    google.maps.places.AutocompleteSuggestion[]
  >([]);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!placesLib) return;
    const { AutocompleteSessionToken, AutocompleteSuggestion } = placesLib;

    if (!inputString || inputString.trim().length < 3) {
      setSuggestions([]);
      return;
    }

    if (!sessionTokenRef.current) {
      sessionTokenRef.current = new AutocompleteSessionToken();
    }

    let cancelled = false;
    setIsLoading(true);

    const timer = setTimeout(() => {
      AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: inputString,
        sessionToken: sessionTokenRef.current ?? undefined,
      })
        .then((res) => {
          if (!cancelled) {
            setSuggestions(res.suggestions || []);
            setIsLoading(false);
          }
        })
        .catch((err) => {
          console.error('Autocomplete error:', err);
          if (!cancelled) {
            setSuggestions([]);
            setIsLoading(false);
          }
        });
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [placesLib, inputString]);

  const selectSuggestion = async (
    suggestion: google.maps.places.AutocompleteSuggestion
  ): Promise<{ address: string; lat: number; lng: number } | null> => {
    if (!suggestion.placePrediction) return null;
    try {
      const place = suggestion.placePrediction.toPlace();
      await place.fetchFields({
        fields: ['formattedAddress', 'location', 'displayName'],
      });
      const loc = place.location;
      const address =
        place.formattedAddress ||
        place.displayName ||
        suggestion.placePrediction.text.text;
      sessionTokenRef.current = null;
      setSuggestions([]);
      if (loc) {
        return { address, lat: loc.lat(), lng: loc.lng() };
      }
      return null;
    } catch (err) {
      console.error('fetchFields error:', err);
      return null;
    }
  };

  return {
    suggestions,
    isLoading,
    selectSuggestion,
    clearSuggestions: () => {
      sessionTokenRef.current = null;
      setSuggestions([]);
    },
  };
}
