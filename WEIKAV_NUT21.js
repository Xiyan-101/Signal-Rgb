export function Name() { return "WEIKAV NUT21"; }
export function Version() { return "1.1.2"; }
export function VendorId() { return 0x0C45; }
// 0x880C = wired, 0xFEF9 = 2.4G dongle
export function ProductId() { return [0x800E, 0xFEFA]; }
export function Publisher() { return "Xiyan-101"; }
export function Documentation() { return ""; }
export function Type() { return "Hid"; }
export function DeviceType() { return "keyboard"; }
export function Size() { return [4, 6]; }
export function ImageUrl() { return " "; }
// Anyone else talking to the keyboard fights us for the same HID interface.
export function ConflictingProcesses() {
	return ["Music.exe", "musicplug.exe"];
}
/**
 * Control interface is MI_03 / usage 0x61 on both transports; only the usage
 * page differs:
 *   wired  0x880C -> 0xFF68
 *   2.4G   0xFEF9 -> 0xFF60   (verified on hardware)
 */
export function Validate(endpoint) {
	return endpoint.usage === 0x0061
		&& (endpoint.usage_page === 0xFF68 || endpoint.usage_page === 0xFF60);
}
/* global
shutdownMode:readonly
shutdownColor:readonly
LightingMode:readonly
forcedColor:readonly
protocol:readonly
*/
export function ControllableParameters() {
	return [
		{ property: "shutdownMode", group: "lighting", label: "Shutdown Mode", description: "Sets whether the device should follow SignalRGB shutdown color, or go back to hardware lighting", type: "combobox", values: ["SignalRGB", "Hardware"], default: "Hardware" },
		{ property: "shutdownColor", group: "lighting", label: "Shutdown Color", description: "Color applied when Shutdown Mode is SignalRGB and the system or SignalRGB shuts down", min: "0", max: "360", type: "color", default: "#000000" },
		{ property: "LightingMode", group: "lighting", label: "Lighting Mode", description: "Canvas follows the active effect, Forced uses a single color", type: "combobox", values: ["Canvas", "Forced"], default: "Canvas" },
		{ property: "forcedColor", group: "lighting", label: "Forced Color", min: "0", max: "360", type: "color", default: "#009bde" },
		{
			property: "protocol", group: "performance", label: "Data Channel",
			description: "Realtime streams frames over HID command 0x32 (~250 fps, RAM only). Stored table uses command 0x24 (~2 fps, writes flash) - use it only if realtime glitches.",
			type: "combobox", values: ["Realtime", "Stored table"], default: "Realtime",
		},
	];
}
export function Initialize() {
	NUT21.Initialize();
}
export function Render() {
	NUT21.Render();
}
export function Shutdown(SystemSuspending) {
	if (SystemSuspending) {
		// Sleep / shutdown: always go dark, whatever the user configured.
		NUT21.Shutdown("#000000");
		return;
	}
	/* eslint-disable-next-line no-undef */
	if (shutdownMode === "SignalRGB") {
		/* eslint-disable-next-line no-undef */
		NUT21.Shutdown(shutdownColor);
	} else {
		// "Hardware": hand the keyboard back to its own firmware.
		NUT21.RestoreHardwareLighting();
	}
}
/**
 * WEIKAV NUT21 (VID 0x0C45 / PID 0x880C, Sonix).
 *
 * Control interface MI_03, usage page 0xFF68, usage 0x61, 65-byte output
 * reports (report id 0 + 64 byte payload).
 *
 * Realtime channel (what the vendor's Music.exe uses, recovered from
 * musicplug.exe at 0x409537):
 *
 *   packet: AA 32 <size> <addrLo> <addrHi> 00 00 00 <data[56]>
 *   frame : N x [ledId, r, g, b] followed by the marker AA 55
 *
 * Every packet is applied immediately, so a frame only costs ceil(len/56)
 * writes (~0.5 ms each) --- 250+fps only valid for 2.4G. Wired 0xFF68 cannot sustain full rate.
 *
 * Stored channel (command 0x24) writes the 512-byte LED table to flash and
 * needs ~40 ms per packet; kept only as a fallback.
 */
export class NUT21_Device_Protocol {
	constructor() {
		this.Config = {
			DeviceName: "WEIKAV NUT21",
			DeviceEndpoint: {
				usage: 0x0061,
				usage_pages: [0xFF68, 0xFF60],
				collection: 0x0000,
			},
		};
		this.writeLength = 65;
		this.lastKeepAlive = 0;
		this.lastMode = 0;
		this.lastForcedRgb = "";
		this.ledIds = [];
		this.lastRealtimeFrame = 0;
		this.realtimeIntervalWired = 18; // 有线最小帧间隔ms，抑制闪烁
		this.realtimeIntervalWireless = 28; // 2.4G 最小帧间隔ms，降低丢包和卡顿
		this.realtimePacketDelay = 8; // 实时分包之间的微延迟，避免接收器队列堆积
	}
	Initialize() {
		/* eslint-disable no-undef */
		const info = device.getDeviceInfo() || {};
		device.log(`NUT21 detected: ${info.product || "unknown product"}`);
		device.setName(this.Config.DeviceName);
		device.setSize([4, 6]);
		try {
			const hidInfo = device.getHidInfo ? device.getHidInfo() : null;
			if (hidInfo && hidInfo.writeLength) this.writeLength = hidInfo.writeLength;
			device.log(`NUT21 writeLength = ${this.writeLength}`);
		} catch (error) {
			device.log(`NUT21 getHidInfo failed: ${error}`);
		}
		/* eslint-enable no-undef */
		this.ledIds = NUT21_LAYOUT.ledIds.slice();
		device.setControllableLeds(NUT21_LAYOUT.names, NUT21_LAYOUT.positions);
		this.detectEndpoint();

		// Custom mode so the stored table is the base layer; streamed frames
		// overlay it and the keyboard falls back to it when SignalRGB stops.
		this.lastMode = 128;

		// 2.4G 下 mode 128 可能会和实时流互相打断；先记录状态，等 Render
		// 进入实时流后再覆盖。有线仍保持原来的初始化行为。
		if (this.usagePage === 0xFF68) {
			this.sendEffect(128, [255, 255, 255], 6, 3, 1);
		}

		this.lastKeepAlive = Date.now();
	}
	detectEndpoint() {
		/* eslint-disable no-undef */
		const wanted = this.Config.DeviceEndpoint;
		for (const current of device.getHidEndpoints()) {
			if (
				current.usage === wanted.usage &&
				wanted.usage_pages.includes(current.usage_page) &&
				(current.collection === wanted.collection || wanted.collection === undefined)
			) {
				this.usagePage = current.usage_page;
				device.set_endpoint(current.interface, current.usage, current.usage_page, current.collection);
				device.log(`Using endpoint interface ${current.interface} (usage page 0x${current.usage_page.toString(16)})`);
				return;
			}
		}
		device.log("NUT21 control endpoint not found, falling back to interface 3 / 0xFF68");
		device.set_endpoint(3, 0x0061, 0xFF68, 0x0000);
		/* eslint-enable no-undef */
	}
	/** Push one 64-byte payload; always prepend report id 0 for HID report */
	writePayload(pkt) {
		/* eslint-disable no-undef */
		const out = [0x00].concat(pkt);
		if (out.length > this.writeLength) {
			device.log(`warning: packet overflow writeLength ${this.writeLength}`);
		}
		device.write(out.slice(0, this.writeLength), this.writeLength);
		/* eslint-enable no-undef */
	}
	/** Generic 0xAA packet with the standard 8-byte header. */
	packet(cmd, size, addr, data, last) {
		const pkt = new Array(64).fill(0);
		pkt[0] = 0xAA;
		pkt[1] = cmd;
		pkt[2] = size;
		pkt[3] = addr & 0xFF;
		pkt[4] = (addr >> 8) & 0xFF;
		pkt[6] = last ? 1 : 0;
		for (let i = 0; i < size; i++) pkt[8 + i] = data[i] & 0xFF;
		return pkt;
	}
	/** Chunked write for the stored-table path (0x24). */
	writeChunked(cmd, data, packetDelay) {
		const chunk = 56;
		const total = Math.max(1, Math.ceil(data.length / chunk));
		for (let i = 0; i < total; i++) {
			const addr = i * chunk;
			const last = i === total - 1;
			const size = last ? data.length - addr : chunk;
			const part = [];
			for (let k = 0; k < size; k++) part[k] = data[addr + k];
			this.writePayload(this.packet(cmd, size, addr, part, last));
			if (packetDelay) {
				/* eslint-disable-next-line no-undef */
				device.pause(packetDelay);
			}
		}
	}
	sendEffect(mode, rgb, brightness, speed, direction) {
		const data = new Array(16).fill(0);
		data[0] = mode;
		data[1] = rgb[0]; data[2] = rgb[1]; data[3] = rgb[2];
		data[4] = 255;
		data[9] = brightness;
		data[10] = speed;
		data[11] = direction;
		data[14] = 0xAA;
		data[15] = 0x55;
		this.writeChunked(0x23, data, 0);
	}
	/** True when the fast per-key channel is selected. */
	get realtime() {
		/* eslint-disable-next-line no-undef */
		return protocol !== "Stored table";
	}
	grabColors(overrideColor) {
		const positions = NUT21_LAYOUT.positions;
		const colors = [];
		for (let i = 0; i < positions.length; i++) {
			if (overrideColor) {
				colors.push(hexToRgb(overrideColor));
			} else if (LightingMode === "Forced") {
				colors.push(hexToRgb(forcedColor));
			} else {
				/* eslint-disable-next-line no-undef */
				colors.push(device.color(positions[i][0], positions[i][1]));
			}
		}
		return colors;
	}
	/**
	 * Realtime frame: [ledId, r, g, b] per key + the AA 55 marker.
	 * 87 keys => 350 bytes => 7 packets.
	 */
	sendRealtime(colors) {
		const buf = [];
		for (let i = 0; i < this.ledIds.length; i++) {
			const c = colors[i] || [0, 0, 0];
			buf.push(this.ledIds[i] & 0xFF, c[0] & 0xFF, c[1] & 0xFF, c[2] & 0xFF);
		}
		buf.push(0xAA, 0x55);

		const chunk = 56;
		const total = Math.ceil(buf.length / chunk);

		for (let i = 0; i < total; i++) {
			const addr = i * chunk;
			const size = Math.min(chunk, buf.length - addr);
			const pkt = new Array(64).fill(0);

			pkt[0] = 0xAA;
			pkt[1] = 0x32;
			pkt[2] = size;
			pkt[3] = addr & 0xFF;
			pkt[4] = (addr >> 8) & 0xFF;

			for (let k = 0; k < size; k++) {
				pkt[8 + k] = buf[addr + k];
			}

			this.writePayload(pkt);

			// 最后一包不需要等待；给接收器一点时间处理分包，避免队列堆积。
			if (i < total - 1 && this.realtimePacketDelay > 0) {
				/* eslint-disable-next-line no-undef */
				device.pause(this.realtimePacketDelay);
			}
		}
	}
	/** Fallback: 512-byte stored table, 128 x [ledId, r, g, b]. */
	sendTable(colors) {
		const table = new Array(512).fill(0);
		for (let led = 0; led < 128; led++) table[led * 4] = led;
		for (let i = 0; i < this.ledIds.length; i++) {
			const led = this.ledIds[i];
			const c = colors[i] || [0, 0, 0];
			table[led * 4 + 1] = c[0] & 0xFF;
			table[led * 4 + 2] = c[1] & 0xFF;
			table[led * 4 + 3] = c[2] & 0xFF;
		}
		this.writeChunked(0x24, table, 40);
	}
	Render() {
		const now = Date.now();
		const isWired = this.usagePage === 0xFF68;

		if (now - this.lastKeepAlive > 3000) {
			this.lastKeepAlive = now;

			if (this.forced()) {
				// Forced 模式需要保持静态颜色。
				this.lastMode = 1;
				this.sendEffect(1, hexToRgb(forcedColor), 6, 3, 1);
				this.lastForcedRgb = hexToRgb(forcedColor).join(",");
			} else if (isWired) {
				// 有线 Canvas 实时渲染时，跳过 keep-alive 重发 mode 128，
				// 避免打断实时流造成闪烁。
			} else {
				// 2.4G Canvas 模式也不要周期性切回 mode 128。
				// mode 128 是存储表/自定义模式，可能覆盖或打断 0x32 实时流，
				// 造成周期性卡顿、闪烁或短暂变黑。
				// 设备重新枚举、掉线或初始化时由 Initialize() 处理。
			}
		}

		if (this.forced()) {
			// A single colour: mode 1 "static" is both simpler and brighter
			// than the realtime overlay --- it is full 8-bit (verified on
			// hardware: #123456 reads back as 17,51,85) and holds the colour
			// without being refreshed, so one packet is enough.
			const rgb = hexToRgb(forcedColor);
			const key = rgb.join(",");
			if (key !== this.lastForcedRgb) {
				this.lastForcedRgb = key;
				this.lastMode = 1;
				this.sendEffect(1, rgb, 6, 3, 1);
			}
			return;
		}

		// Canvas: the stored table is the base layer, streamed frames overlay it.
		const colors = this.grabColors();

		if (this.realtime) {
			const interval = isWired
				? this.realtimeIntervalWired
				: this.realtimeIntervalWireless;

			if (now - this.lastRealtimeFrame < interval) {
				return;
			}

			this.sendRealtime(colors);
			this.lastRealtimeFrame = now;
		} else if (now - (this.lastTableAt || 0) > 450) {
			this.lastTableAt = now;
			this.sendTable(colors);
		}
	}
	/** True when the plugin should render one flat colour. */
	forced() {
		/* eslint-disable-next-line no-undef */
		return LightingMode === "Forced";
	}
	/**
	 * Hand the keyboard back to its own firmware ("Shutdown Mode = Hardware").
	 *
	 * Doing nothing is NOT enough: Initialize wrote mode 128 (custom) to flash,
	 * so the device would stay parked on the stale per-key table left by the
	 * official web driver. Verified on hardware that SET_LED_EFFECT survives the
	 * plugin exiting, so we explicitly switch to a firmware animation instead.
	 *
	 * Mode 9 is the built-in "rainbow" effect --- a sane, self-running default
	 * that needs no host. It also overwrites the overlay on screen immediately.
	 */
	RestoreHardwareLighting() {
		// Wipe the transient overlay so no stale frame lingers on top.
		this.sendRealtime(new Array(this.ledIds.length).fill([0, 0, 0]));
		this.lastMode = HARDWARE_MODE;
		this.lastForcedRgb = "";
		this.sendEffect(HARDWARE_MODE, [255, 255, 255], 6, 3, 1);
	}
	Shutdown(color) {
		const rgb = hexToRgb(color || "#000000");
		const solid = new Array(this.ledIds.length).fill(rgb);
		// Two realtime frames make the change instant (Render has stopped by
		// now), but 0x32 is only a transient overlay that decays after ~1-2 s,
		// so it cannot hold the colour on its own.
		for (let i = 0; i < 2; i++) this.sendRealtime(solid);
		// Mode 1 = "static" is the mode that actually uses the effect colour
		// (custom mode 128 ignores it and shows the stored table instead).
		// Verified on hardware: #123456 reads back as (17,51,85) and survives.
		this.lastMode = 1;
		this.lastForcedRgb = "";
		this.sendEffect(1, rgb, 6, 3, 1);
	}
}
/**
 * Firmware effect used when Shutdown Mode = "Hardware".
 * 9 = the built-in rainbow animation (see tools/NUT21.py MODE list); any
 * non-custom mode works, this one is just a good self-running default.
 */
const HARDWARE_MODE = 9;
const NUT21_LAYOUT = {
	ledIds: [
		0,92,85,
		29,30,31,109,
		45,46,47,
		61,62,63,110,
		77,78,79,
		93,94,   95,
	],
	names: [
		"Esc","Backspace","Fn",
		"NumLock","Num /","Num *", "Num -",
		"Num 7", "Num 8", "Num 9",
		"Num 4", "Num 5", "Num 6", "Num +",
		"Num 1", "Num 2", "Num 3",
		"Num 0", 		  "Num .","Num Enter",
	],
	positions: [
		[0,0],[1,0],[2,0],
		[0,1],[1,1],[2,1],[3,1],
		[0,2],[1,2],[2,2],
		[0,3],[1,3],[2,3],[3,3],
		[0,4],[1,4],[2,4],
		[0,5],		[2,5],[3,5],
	],
};
const NUT21 = new NUT21_Device_Protocol();
function hexToRgb(hex) {
	const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
	if (!result) return [0, 0, 0];
	return [parseInt(result[1], 16), parseInt(result[2], 16), parseInt(result[3], 16)];
}
