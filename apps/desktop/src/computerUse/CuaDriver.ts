import { Schema, Effect, FileSystem, Path } from "effect";
import { McpClient, McpProtocol, McpSchema } from "effect/ai";
import { ChildProcess } from "effect/process";

const WindowBounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
const DriverWindow = Schema.Struct({
  pid: Schema.Int,
  window_id: Schema.Int,
  app_name: Schema.String,
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  bounds: WindowBounds,
});
export type DriverWindow = typeof DriverWindow.Type;

const WindowList = Schema.Struct({ windows: Schema.Array(DriverWindow) });
const Permissions = Schema.Struct({
  accessibility: Schema.Boolean,
  screen_recording: Schema.Boolean,
  source: Schema.Struct({
    bundle_id: Schema.Literal("com.trycua.driver"),
    attribution: Schema.Literal("driver-daemon"),
  }),
});

const WindowState = Schema.Struct({
  pid: Schema.Int,
  window_id: Schema.Int,
  window_bounds: WindowBounds,
  screenshot_width: Schema.Int,
  screenshot_height: Schema.Int,
  screenshot_frame_valid: Schema.Literal(true),
  tree_markdown: Schema.String,
  elements_complete: Schema.optionalKey(Schema.Boolean),
  elements: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      label: Schema.optionalKey(Schema.String),
      value: Schema.optionalKey(Schema.Unknown),
      enabled: Schema.optionalKey(Schema.Boolean),
      actions: Schema.optionalKey(Schema.Array(Schema.String)),
      frame: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({ x: Schema.Finite, y: Schema.Finite, w: Schema.Finite, h: Schema.Finite }),
        ),
      ),
      element_token: Schema.optionalKey(Schema.String),
    }),
  ),
  degraded_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodePermissions = Schema.decodeUnknownOption(Permissions);
const decodeWindowState = Schema.decodeUnknownOption(WindowState);

const Action = Schema.Struct({
  route: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  effect: Schema.optionalKey(Schema.String),
});

const tools = {
  list: new McpSchema.Tool({ name: "list_windows", inputSchema: { type: "object" } }),
  permissions: new McpSchema.Tool({ name: "check_permissions", inputSchema: { type: "object" } }),
  observe: new McpSchema.Tool({ name: "get_window_state", inputSchema: { type: "object" } }),
  click: new McpSchema.Tool({ name: "click", inputSchema: { type: "object" } }),
};

const application = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver";
const maximumImageDimension = 1024;
const maximumImageBytes = 5 * 1024 * 1024;

export const open = Effect.fn("CuaDriver.open")(function* (home: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const socket = path.join(home, "Library", "Caches", "cua-driver", "cua-driver.sock");
  if (!(yield* fs.exists(application).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* Effect.fail("driver-missing" as const);
  }
  if (!(yield* fs.exists(socket).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* Effect.fail("driver-offline" as const);
  }
  const protocol = McpProtocol.v2025_06_18;
  const transport = yield* McpClient.stdio({
    protocol,
    command: ChildProcess.make(application, ["mcp", "--socket", socket]),
    maxMessageBytes: "8 MiB",
  }).pipe(Effect.mapError(() => "driver-offline" as const));
  const client = yield* McpClient.make({
    name: "T3 Code Computer Use",
    version: "1.0.0",
    timeout: "3 seconds",
  }).pipe(
    Effect.provideService(McpClient.Transport, transport),
    Effect.mapError(() => "driver-offline" as const),
  );

  const advertised = yield* client
    .listTools({
      timeout: "3 seconds",
      limits: { maxItems: 200, maxPages: 4 },
    })
    .pipe(Effect.mapError(() => "driver-incompatible" as const));
  const expected = [
    [tools.permissions, ["prompt"]],
    [tools.list, ["pid"]],
    [tools.observe, ["pid", "window_id", "max_dimension", "max_elements", "max_depth"]],
    [tools.click, ["pid", "window_id", "delivery_mode", "element_token", "x", "y"]],
  ] as const;
  for (const [tool, params] of expected) {
    const properties = advertised.find(({ name }) => name === tool.name)?.inputSchema.properties;
    if (!properties || !params.every((name) => Object.hasOwn(properties, name))) {
      return yield* Effect.fail("driver-incompatible" as const);
    }
  }

  return {
    permissions: client
      .callTool({ tool: tools.permissions, arguments: { prompt: false } }, { timeout: "3 seconds" })
      .pipe(
        Effect.mapError(() => "driver-offline" as const),
        Effect.flatMap(({ structuredContent }) => {
          const result = decodePermissions(structuredContent);
          return result._tag === "None"
            ? Effect.fail("driver-incompatible" as const)
            : Effect.succeed(result.value.accessibility && result.value.screen_recording);
        }),
      ),
    windows: (pid?: number) =>
      client
        .callTool(
          { tool: tools.list, schema: WindowList, arguments: pid === undefined ? {} : { pid } },
          { timeout: "3 seconds" },
        )
        .pipe(
          Effect.map(({ windows }) => windows),
          Effect.mapError(() => "The selected window could not be checked."),
        ),
    observe: (window: DriverWindow) =>
      client
        .callTool(
          {
            tool: tools.observe,
            arguments: {
              pid: window.pid,
              window_id: window.window_id,
              max_dimension: maximumImageDimension,
              max_elements: 160,
              max_depth: 12,
            },
          },
          { timeout: "15 seconds" },
        )
        .pipe(
          Effect.mapError(() => "The driver could not observe the selected window."),
          Effect.flatMap((response) => {
            const state = decodeWindowState(response.structuredContent);
            const image = response.content.find(
              (item) => item.type === "image" && item.mimeType === "image/png",
            );
            if (
              state._tag === "None" ||
              image?.type !== "image" ||
              image.data.byteLength > maximumImageBytes
            ) {
              return Effect.fail(
                "The driver could not produce a bounded screenshot and window tree.",
              );
            }
            if (
              state.value.pid !== window.pid ||
              state.value.window_id !== window.window_id ||
              state.value.screenshot_width <= 0 ||
              state.value.screenshot_width > maximumImageDimension ||
              state.value.screenshot_height <= 0 ||
              state.value.screenshot_height > maximumImageDimension
            ) {
              return Effect.fail(
                "The screenshot and Accessibility tree could not be matched to the selected window.",
              );
            }
            return Effect.succeed({
              ...state.value,
              screenshot: {
                data: Buffer.from(image.data).toString("base64"),
                mimeType: "image/png" as const,
                width: state.value.screenshot_width,
                height: state.value.screenshot_height,
              },
            });
          }),
        ),
    click: (window: DriverWindow, target: { element_token: string } | { x: number; y: number }) =>
      client
        .callTool(
          {
            tool: tools.click,
            schema: Action,
            arguments: {
              pid: window.pid,
              window_id: window.window_id,
              delivery_mode: "background",
              ...target,
            },
          },
          { timeout: "8 seconds" },
        )
        .pipe(
          Effect.mapError(
            () => "The driver could not confirm dispatch. Observe the window before retrying.",
          ),
        ),
  };
});

export type Driver = Effect.Success<ReturnType<typeof open>>;
