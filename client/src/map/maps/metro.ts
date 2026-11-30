import metroMap from "./metro.map";
import { parseValveMap } from "../mapformat";

// METRO — nighttime underground subway station authored in TrenchBroom Valve-220
// `.map` format. Features damp glazed-tile platforms, a sunken rail pit with a
// walkable parked commuter train car, an overhead glass-and-steel skybridge, a
// warm sodium-lit West maintenance corridor, backlit platform signs, turnstiles,
// and an open midnight street skylight above the North concourse.
export const METRO = parseValveMap("metro", metroMap);
