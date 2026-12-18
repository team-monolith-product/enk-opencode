import { Hono } from "hono"
import { describeRoute, resolver, validator } from "hono-openapi"
import z from "zod"
import { AutoThumbnail } from "../../enk/auto-thumbnail"
import { Instance } from "../../project/instance"
import { Log } from "../../util/log"
import { lazy } from "../../util/lazy"
import { errors } from "../error"

const log = Log.create({ service: "server.auto-thumbnail" })

const Uploaded = z.object({ state: z.enum(["uploaded", "unavailable"]) }).meta({ ref: "AutoThumbnailUpload" })

export const AutoThumbnailRoutes = lazy(() =>
  new Hono().put(
    "/",
    describeRoute({
      summary: "Upload the auto thumbnail",
      description:
        "Send a screenshot of the running preview to hackathon-rails as the project's gallery card image. The phase follows the request directory.",
      operationId: "enk.autoThumbnail.upload",
      responses: {
        200: { description: "Upload state", content: { "application/json": { schema: resolver(Uploaded) } } },
        ...errors(400),
      },
    }),
    validator("json", z.object({ type: z.string(), data: z.string().min(1) })),
    async (c) => {
      const body = c.req.valid("json")
      try {
        return c.json({ state: await AutoThumbnail.upload({ directory: Instance.directory, ...body }) })
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (err instanceof AutoThumbnail.Invalid) return c.json({ error }, 400)
        log.warn("auto thumbnail upload failed", { error })
        return c.json({ error }, 502)
      }
    },
  ),
)
