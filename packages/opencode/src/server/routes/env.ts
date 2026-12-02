import { Hono } from "hono"
import { describeRoute, resolver } from "hono-openapi"
import z from "zod"
import { Flag } from "../../flag/flag"

export const EnvRoutes = () =>
  new Hono().get(
    "/",
    describeRoute({
      summary: "Get environment",
      description: "Retrieve runtime environment values exposed to the client.",
      operationId: "env.get",
      responses: {
        200: {
          description: "Environment",
          content: {
            "application/json": {
              schema: resolver(
                z
                  .object({
                    serveDomain: z.string().optional(),
                    jupyterhubUser: z.string().optional(),
                    environment: z.string().optional(),
                    aiModel: z.string().optional(),
                    aiModelVariant: z.string().optional(),
                    consentRequired: z.boolean().optional(),
                    deleteAllFiles: z.boolean().optional(),
                    sessionLimit: z.number().int().optional(),
                  })
                  .meta({
                    ref: "Env",
                  }),
              ),
            },
          },
        },
      },
    }),
    async (c) => {
      return c.json({
        ...(Flag.OPENCODE_SERVE_DOMAIN ? { serveDomain: Flag.OPENCODE_SERVE_DOMAIN } : {}),
        ...(Flag.JUPYTERHUB_USER ? { jupyterhubUser: Flag.JUPYTERHUB_USER } : {}),
        ...(Flag.ENVIRONMENT ? { environment: Flag.ENVIRONMENT } : {}),
        ...(Flag.ENK_AI_MODEL ? { aiModel: Flag.ENK_AI_MODEL } : {}),
        ...(Flag.ENK_AI_MODEL_VARIANT ? { aiModelVariant: Flag.ENK_AI_MODEL_VARIANT } : {}),
        ...(Flag.ENK_CONSENT_REQUIRED ? {} : { consentRequired: false }),
        ...(Flag.ENK_DELETE_ALL_FILES ? {} : { deleteAllFiles: false }),
        sessionLimit: Flag.ENK_SESSION_LIMIT,
      })
    },
  )
