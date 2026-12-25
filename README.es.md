<div align="center">
  <a href="https://traceroot.ai/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-logo-es">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="frontend/ui/public/images/traceroot_logo_dark.png">
      <source media="(prefers-color-scheme: light)" srcset="frontend/ui/public/images/traceroot_logo_light.png">
      <img src="frontend/ui/public/images/traceroot_logo_light.png" alt="traceroot Logo" width="560">
    </picture>
  </a>

traceroot: la plataforma de código abierto que mejora tus agentes de IA de forma continua.

  [![Y Combinator][y-combinator-image]][y-combinator-url]
  [![License][license-image]][license-url]
  [![built with traceroot](docs/images/badges/built-with-traceroot.svg)](#insignias)
  [![X (Twitter)][twitter-image]][twitter-url]
  [![Discord][discord-image]][discord-url]
  [![Documentation][docs-image]][docs-url]
  [![PyPI SDK Downloads][pypi-sdk-downloads-image]][pypi-sdk-downloads-url]
  [![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-5562EA)](https://deepwiki.com/traceroot-ai/traceroot)

  <p>
    <a href="https://traceroot.ai/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-website-es">Sitio web</a> ·
    <a href="https://app.traceroot.ai">Cloud</a> ·
    <a href="https://traceroot.ai/docs/getting-started/introduction?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=github-navigation&amp;utm_content=readme-docs-es">Documentación</a> ·
    <a href="https://discord.gg/TM2m3CtKuC">Comunidad</a>
  </p>
</div>

<p align="center">
  <a href="./README.md"><img alt="README in English" src="https://img.shields.io/badge/English-f8f8f8"></a>
  <a href="./README.zh.md"><img alt="简体中文版自述文件" src="https://img.shields.io/badge/简体中文-f8f8f8"></a>
  <a href="./README.ko.md"><img alt="한국어 README" src="https://img.shields.io/badge/한국어-f8f8f8"></a>
  <a href="./README.es.md"><img alt="README en español" src="https://img.shields.io/badge/Español-f8f8f8"></a>
</p>

<p align="center">⭐ Ayúdanos a llegar a más desarrolladores y a hacer crecer la comunidad de traceroot. ¡Dale una estrella a este repositorio!</p>

## traceroot

La alternativa de código abierto a Braintrust. Encuentra los patrones detrás de los problemas de tu agente en producción. Publica correcciones verificadas con tu agente de programación.

https://github.com/user-attachments/assets/e61e1906-ff03-4440-83b4-fe73928a54aa

## Funciones principales

### Convierte los fallos en producción en mejoras probadas

Traza las ejecuciones en producción, usa detectores para evaluar el comportamiento y convierte los patrones que se repiten en señales de mejora. Tu agente de programación usa la CLI de traceroot para investigar esas señales y hacer cambios locales, y luego los verifica con evaluaciones offline. Cuando publicas, las nuevas trazas de producción alimentan la siguiente ronda de detección, señales y verificación, y así se cierra un ciclo de mejora continua.

| Paso | Descripción |
| ---- | ----------- |
| **[Trazar](https://traceroot.ai/docs/tracing/get-started)** | Mira cada llamada al modelo, cada llamada a herramientas y cada respuesta, con entradas, salidas, latencia y costo. |
| **[Detectar](https://traceroot.ai/docs/detectors/introduction)** | Define cómo es un buen comportamiento. Marca automáticamente las ejecuciones en producción que no lo cumplen. |
| **[Señales](https://traceroot.ai/docs/signals/introduction)** | Agrupa los resultados de los jueces en señales. Un agente de programación en segundo plano investiga las trazas y el código de GitHub conectado dentro de un sandbox para sugerir correcciones. |
| **[Verificar](https://traceroot.ai/docs/evals/get-started)** | Ejecuta evaluaciones con tus conjuntos de datos y compara versiones para medir las mejoras y detectar regresiones. |

## ⭐ Dale una estrella al repositorio

Si te gusta lo que estamos construyendo, dale una estrella ⭐ a traceroot para que más desarrolladores lo descubran.

<p align="center">
  <a href="https://github.com/traceroot-ai/traceroot">
    <img src="docs/images/github-star-demo.gif" alt="Cómo dar una estrella al repositorio de traceroot en GitHub" width="100%">
  </a>
</p>

## Configurar traceroot

Envía tu primera traza a [traceroot Cloud](https://app.traceroot.ai) o a tu propia [instancia de traceroot](#primeros-pasos-con-traceroot): ejecuta un comando y deja que tu agente de programación agregue la instrumentación, o configura un SDK manualmente.

### Con tu agente de programación

<a id="cli-quickstart"></a>

Ejecuta esto desde la raíz del repositorio que quieres trazar:

```bash
npx -y traceroot-cli@latest setup
```

Funciona con Claude Code, Codex, Cursor, OpenCode, Pi, Antigravity y más.

La [CLI de traceroot](https://github.com/traceroot-ai/traceroot-cli#readme) inicia sesión desde tu navegador (donde puedes crear una cuenta gratis), escribe una clave de API del proyecto en el archivo env de tu aplicación, hace que Claude Code o Codex agregue el SDK y espera tu primera traza. Necesita Node.js 20.12 o posterior.

- ¿Usas otro agente de programación? El comando `setup` puede escribir el cambio como una tarea para que ese agente la ejecute.
- ¿Lo alojas tú mismo? Apunta `setup` a tu instancia con `--host` (el origen de la API) y `--auth-host` (el origen de la aplicación web).

Consulta la [guía de configuración](https://traceroot.ai/docs/tracing/get-started) para ver cada paso, el alojamiento propio y la solución de problemas.

Cuando empiecen a llegar trazas, tu agente de programación puede leerlas mediante el [servidor MCP](https://traceroot.ai/docs/mcp/get-started) o la [CLI](https://traceroot.ai/docs/cli/get-started).

### Manualmente con un SDK

¿Prefieres configurar la instrumentación tú mismo? Usa el **[SDK de Python](https://github.com/traceroot-ai/traceroot-py#readme)** o el **[SDK de TypeScript](https://github.com/traceroot-ai/traceroot-ts#readme)**. El siguiente ejemplo envía una llamada al modelo con su traza desde una aplicación de TypeScript.

<details>
<summary>Ejecuta un ejemplo mínimo en TypeScript</summary>

Necesitas Node.js y npm, una clave de API de un proyecto de traceroot y una clave de API de OpenAI. Si lo alojas tú mismo, reemplaza la URL del host de abajo por el origen de la API de tu instancia (por ejemplo, `http://localhost:8000`).

**1. Instala el SDK** en tu proyecto de TypeScript:

```sh
npm install @traceroot-ai/traceroot openai
```

**2. Configura tus claves de API:**

```bash
export TRACEROOT_API_KEY="your-project-api-key"
export TRACEROOT_HOST_URL="https://app.traceroot.ai"
export OPENAI_API_KEY="your-openai-api-key"
```

**3. Traza una llamada del agente.** Guarda esto como `example.ts`:

```typescript
import OpenAI from 'openai';
import { TraceRoot, observe } from '@traceroot-ai/traceroot';

TraceRoot.initialize({ instrumentModules: { openAI: OpenAI } });
const openai = new OpenAI();

const myAgent = observe({ name: 'my_agent', type: 'agent' }, async (query: string) => {
  const response = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: query }],
  });
  return response.choices[0].message.content;
});

async function main() {
  try {
    await myAgent("What's the weather in SF?");
  } finally {
    await TraceRoot.shutdown();
  }
}

main().catch(console.error);
```

**4. Ejecútalo** con `npx tsx example.ts` y luego abre la página **Traces** de tu proyecto para inspeccionar la ejecución del agente. Este ejemplo hace una llamada a la API de OpenAI.

</details>

## Primeros pasos con traceroot

### traceroot Cloud

[Crea una cuenta](https://app.traceroot.ai) para empezar sin tener que ejecutar la plataforma tú mismo.

### Alojamiento propio

Con Git, Docker Compose y Make instalados, ejecútalo localmente:

```bash
git clone https://github.com/traceroot-ai/traceroot.git
cd traceroot
cp .env.example .env
make prod-lite
```

`make prod-lite` genera tus propias credenciales en `.env`; guarda una copia de seguridad de ese archivo. La guía de abajo explica cómo actualizar una instalación existente.

Abre [localhost:3000](http://localhost:3000). Consulta la [guía de alojamiento propio](https://traceroot.ai/docs/developer/self-hosting) para ver los detalles de configuración y despliegue.

Para producción, despliégalo en Kubernetes con el [chart de Helm](https://github.com/traceroot-ai/traceroot-k8s), o en AWS con el [módulo de Terraform](https://github.com/traceroot-ai/traceroot-terraform-aws), que aprovisiona la infraestructura e instala el chart.

## Integraciones

### SDK nativos

| Lenguaje | Repositorio |
| -------- | ---------- |
| Python | [traceroot-py](https://github.com/traceroot-ai/traceroot-py) |
| TypeScript | [traceroot-ts](https://github.com/traceroot-ai/traceroot-ts) |

<details open>
<summary>Frameworks, proveedores de modelos y agentes de programación compatibles</summary>

### Frameworks de agentes

| Integración | Compatible con | Descripción |
| ----------- | -------- | ----------- |
| [Agno](https://traceroot.ai/docs/integrations/agno) | Python | Instrumentación automática de ejecuciones de agentes, llamadas a herramientas y razonamiento en varios pasos. |
| [AutoGen](https://traceroot.ai/docs/integrations/autogen) | Python | Instrumentación automática de conversaciones entre varios agentes, bucles de agentes y llamadas a herramientas. |
| [Claude Agent SDK](https://traceroot.ai/docs/integrations/claude-agent-sdk) | Python, JS/TS | Instrumentación automática de invocaciones de agentes, delegaciones a subagentes, llamadas a herramientas y uso de tokens. |
| [CrewAI](https://traceroot.ai/docs/integrations/crewai) | Python | Instrumentación automática de flujos de trabajo colaborativos entre varios agentes y ejecuciones de tareas. |
| [DSPy](https://traceroot.ai/docs/integrations/dspy) | Python | Instrumentación automática de ejecuciones de módulos, predicciones de signatures y las llamadas a LLM subyacentes. |
| [Google ADK](https://traceroot.ai/docs/integrations/google-adk) | Python | Instrumentación automática de ejecuciones de agentes, ejecuciones de herramientas y el bucle del agente en varios turnos. |
| [LangChain & LangGraph](https://traceroot.ai/docs/integrations/langchain) | Python, JS/TS | Instrumentación automática al pasar un callback handler a la aplicación de LangChain. |
| [LangChain DeepAgents](https://traceroot.ai/docs/integrations/langchain-deepagents) | Python, JS/TS | Instrumentación automática al pasar un callback handler al pipeline de DeepAgents. |
| [LlamaIndex](https://traceroot.ai/docs/integrations/llamaindex) | Python | Instrumentación automática de pipelines de RAG, ingesta de documentos, recuperación y síntesis con LLM. |
| [Microsoft Agent Framework](https://traceroot.ai/docs/integrations/microsoft-agent-framework) | Python | Instrumentación automática de ejecuciones de agentes, llamadas a modelos y ejecuciones de herramientas mediante la emisión de OpenTelemetry integrada en Agent Framework. |
| [Mastra](https://traceroot.ai/docs/integrations/mastra) | JS/TS | Instrumentación automática mediante el exportador OTLP de traceroot. |
| [OpenAI Agents SDK](https://traceroot.ai/docs/integrations/openai-agents-sdk) | Python, JS/TS | Instrumentación automática de ejecuciones de agentes, ejecuciones de herramientas y transiciones de handoff. |
| [pi SDK](https://traceroot.ai/docs/integrations/pi) | JS/TS | Instrumentación automática de sesiones integradas del agente de programación pi: ejecuciones de agentes, llamadas a LLM, ejecuciones de herramientas y uso de tokens. |
| [Pydantic AI](https://traceroot.ai/docs/integrations/pydantic-ai) | Python | Instrumentación automática de ejecuciones de agentes, llamadas a LLM e invocaciones de herramientas mediante la compatibilidad nativa de pydantic-ai con OpenTelemetry. |
| [Vercel AI SDK](https://traceroot.ai/docs/integrations/vercel-ai) | JS/TS | Trazado nativo con OpenTelemetry, sin necesidad de configurar `instrumentModules`. AI SDK 7 necesita `@ai-sdk/otel`; AI SDK 6 (versión anterior) usa `experimental_telemetry`. |

### Proveedores de modelos

| Integración | Compatible con | Descripción |
| ----------- | -------- | ----------- |
| [Anthropic](https://traceroot.ai/docs/integrations/anthropic) | Python, JS/TS | Instrumentación automática de la API de Messages. |
| [Google Gemini](https://traceroot.ai/docs/integrations/gemini) | Python | Instrumentación automática mediante el SDK de Google GenAI. |
| [Mistral](https://traceroot.ai/docs/integrations/mistral) | Python | Instrumentación automática de chat completions, llamadas a herramientas y respuestas en streaming de Mistral. |
| [OpenAI](https://traceroot.ai/docs/integrations/openai) | Python, JS/TS | Instrumentación automática de las API Chat Completions y Responses. |
| [OpenRouter](https://traceroot.ai/docs/integrations/openrouter) | Python, JS/TS | Trazado compatible con OpenAI mediante la URL base del SDK de OpenAI; mira los ejemplos de [Python](./examples/python/openrouter-tool-agent) y [TypeScript](./examples/typescript/openrouter). |

### Agentes de programación

| Integración | Compatible con | Descripción |
| ----------- | -------- | ----------- |
| [Claude Code](https://traceroot.ai/docs/integrations/claude-code) | Plugin | Traza las solicitudes de Claude Code, las llamadas a herramientas, los subagentes y el uso de tokens con el plugin de traceroot. |
| [Codex](https://traceroot.ai/docs/integrations/codex) | Plugin | Traza en vivo los turnos de Codex, las llamadas a herramientas, los subagentes y el uso de tokens con el plugin de traceroot. |
| [pi CLI](https://traceroot.ai/docs/integrations/pi-cli) | Extensión | Traza las sesiones interactivas de pi CLI, los turnos, las llamadas a herramientas y el uso de tokens con la extensión de traceroot. |

</details>

> ¿No ves tu framework o proveedor? [Solicita una integración](https://github.com/traceroot-ai/traceroot/issues).

## Seguridad y privacidad

La seguridad y la privacidad de tus datos son nuestra máxima prioridad. Más información en nuestra documentación de [seguridad y privacidad](SECURITY.md).

## Comunidad

Un agradecimiento especial a [pi-mono](https://github.com/badlogic/pi-mono), que impulsa el runtime de nuestros agentes.

**Contribuir** 🤝: Ayuda con código, documentación, integraciones o ejemplos ejecutables. Empieza por la [guía de contribución](CONTRIBUTING.md) y los [issues para principiantes sin asignar que no necesitan aprobación](https://github.com/traceroot-ai/traceroot/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22%20-label%3A%22needs%20approval%22%20no%3Aassignee).

**Soporte** 💬: Si necesitas cualquier tipo de ayuda, solemos responder más rápido en nuestro [canal de Discord](https://discord.gg/TM2m3CtKuC), ¡pero también puedes escribirnos a `founders@traceroot.ai`!

<a id="readme-badge"></a>

## Insignias

Para agregar la insignia al README de tu proyecto, copia el Markdown o el HTML de abajo.

[![built with traceroot](docs/images/badges/built-with-traceroot.svg)](https://traceroot.ai/)

**Markdown**

```markdown
[![built with traceroot](https://raw.githubusercontent.com/traceroot-ai/traceroot/main/docs/images/badges/built-with-traceroot.svg)](https://traceroot.ai/)
```

**HTML**

```html
<a href="https://traceroot.ai/"><img src="https://raw.githubusercontent.com/traceroot-ai/traceroot/main/docs/images/badges/built-with-traceroot.svg" alt="built with traceroot"></a>
```

## Licencia

traceroot usa [Apache 2.0](LICENSE) para el código que está fuera de los directorios llamados `ee`. Esos directorios están cubiertos por la [licencia Enterprise](ee/LICENSE).

## Historial de estrellas

<p align="center">
<a href="https://star-history.com/#traceroot-ai/traceroot&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=traceroot-ai/traceroot&type=Date" style="border-radius: 15px;" />
 </picture>
</a>
</p>

## Colaboradores

<p align="center">
<a href="https://github.com/traceroot-ai/traceroot/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=traceroot-ai/traceroot" alt="colaboradores de traceroot" />
</a>
</p>

<br>

<p align="center">⭐ <b>¡Danos una estrella en GitHub</b> para apoyar a traceroot!</p>

<!-- Links -->
[discord-image]: https://img.shields.io/discord/1395844148568920114?logo=discord&labelColor=%235462eb&logoColor=%23f5f5f5&color=%235462eb
[discord-url]: https://discord.gg/TM2m3CtKuC
[license-image]: https://img.shields.io/badge/License-Apache%202.0-blue.svg
[license-url]: https://opensource.org/licenses/Apache-2.0
[docs-image]: https://img.shields.io/badge/docs-traceroot.ai-0dbf43
[docs-url]: https://traceroot.ai/docs
[pypi-sdk-downloads-image]: https://static.pepy.tech/badge/traceroot
[pypi-sdk-downloads-url]: https://pypi.python.org/pypi/traceroot
[y-combinator-image]: https://img.shields.io/badge/Combinator-S25-orange?logo=ycombinator&labelColor=white
[y-combinator-url]: https://www.ycombinator.com/companies/traceroot-ai
[twitter-image]: https://img.shields.io/twitter/follow/TraceRootAI
[twitter-url]: https://x.com/TraceRootAI
