# Nikolinus

Nikolinus is four small Bun services over one Postgres, with one JSONB document table, one driver and no ORM. The root holds `authentication/`, `database/`, `functions/` and `storage/`.

## Project structure

```
nikolinus/
├── authentication/
│   ├── client/
│   │   └── index.ts
│   ├── src/
│   │   ├── core.ts
│   │   └── server.ts
│   ├── .env
│   ├── package.json
│   └── tsconfig.json
├── database/
│   ├── client/
│   │   └── index.ts
│   ├── src/
│   │   ├── core.ts
│   │   ├── ops.ts
│   │   ├── query.ts
│   │   └── server.ts
│   ├── .env
│   ├── package.json
│   └── tsconfig.json
├── functions/
│   ├── client/
│   │   └── index.ts
│   ├── src/
│   │   ├── handlers/
│   │   │   ├── cleanupExpired.ts
│   │   │   ├── count.ts
│   │   │   ├── gdprWipe.ts
│   │   │   └── hello.ts
│   │   ├── core.ts
│   │   └── server.ts
│   ├── .env
│   ├── package.json
│   └── tsconfig.json
└── storage/
    ├── client/
    │   └── index.ts
    ├── src/
    │   ├── core.ts
    │   └── server.ts
    ├── .env
    ├── package.json
    └── tsconfig.json
```

Ports are 4001 for authentication, 4002 for database, 4003 for functions and 4004 for storage.

## Install

```bash
sudo apt update && sudo apt install -y postgresql curl unzip jq
curl -fsSL https://bun.sh/install | bash
exec $SHELL
sudo -u postgres psql -c "create role nikolinus login password 'CHANGE_ME'" -c "create database nikolinus owner nikolinus"
```

Scaffold the folders and the `.env` files:

```bash
mkdir -p nikolinus/{authentication,database,functions,storage}/{src,client} nikolinus/functions/src/handlers
cd nikolinus
S=$(openssl rand -hex 32); K=$(openssl rand -hex 32)
for d in authentication database functions storage; do
  printf "DATABASE_URL=postgres://nikolinus:CHANGE_ME@127.0.0.1:5432/nikolinus\nJWT_SECRET=$S\nSERVICE_KEY=$K\n" > $d/.env
done
echo "STORAGE_DIR=./data" >> storage/.env
```

Optional `authentication/.env` variables for external providers: `GOOGLE_CLIENT_ID`, `SMS_WEBHOOK_URL`, `SMS_WEBHOOK_KEY`, `EMAIL_WEBHOOK_URL`, `EMAIL_WEBHOOK_KEY`.

## Run

```bash
for d in authentication database functions storage; do (cd $d && bun install); done
(cd authentication && bun run start) &
(cd database && bun run start) &
(cd functions && bun run start) &
(cd storage && bun run start) &
```

Smoke test:

```bash
A=http://localhost:4001 D=http://localhost:4002 F=http://localhost:4003 S=http://localhost:4004
H='content-type: application/json'
T=$(curl -s $A/signup -H "$H" -d '{"email":"a@b.co","password":"password123"}' | jq -r .access)
curl -s $D/doc/todos -H "$H" -H "authorization: Bearer $T" -d '{"title":"ship","done":false}'
curl -s $D/query -H "$H" -H "authorization: Bearer $T" -d '{"collection":"todos","where":[["done","==",false]]}'
curl -s $F/call/hello -H "$H" -d '{"data":{"name":"x"}}'
curl -s $F/call/count -H "$H" -H "authorization: Bearer $T" -d '{"data":{"collection":"todos"}}'
curl -s -X PUT $S/object/notes/hi.txt -H "authorization: Bearer $T" -H "content-type: text/plain" -d 'hello'
```

Access rules per collection are admin-set. The values for `read` and `write` are `public`, `auth`, `owner` (the default), `member` and `none` (supports subcollection patterns like `chats/*/messages`):

```bash
curl -X PUT $D/rules -H "$H" -H "x-service-key: $(grep SERVICE_KEY database/.env | cut -d= -f2)" -d '{"pattern":"chats/*/messages","read":"member","write":"member"}'
```

## Use (web, React Native, Node, Bun)

```ts
import { Auth } from "./authentication/client"
import { Database, FieldValue } from "./database/client"
import { Functions } from "./functions/client"
import { Storage } from "./storage/client"

const base = "https://api.yourcloud.com"
const auth = new Auth(`${base}/authentication`)
const db = new Database(`${base}/database`, auth)
const fn = new Functions(`${base}/functions`, auth)
const storage = new Storage(`${base}/storage`, auth)

await auth.signUp("a@b.co", "password123")

const todo = await db.collection("todos").add({ title: "ship", done: false, likes: [] })
await db.collection("todos").doc(todo.id).update({ done: true, likes: FieldValue.arrayUnion("u1") })

const stop = db
  .collection("todos")
  .where("done", "==", false)
  .orderBy("created_at", "desc")
  .limit(20)
  .onSnapshot((docs) => console.log(docs))

console.log(await fn.call("hello", { name: "world" }))
await storage.ref("avatars/me.txt").put("hello", "text/plain")
```

For backend use, pass the service key as the third argument, for example `new Database(url, undefined, { "x-service-key": KEY })`, and the same code bypasses collection rules.

Run `bun run build:client` in each folder to get a minified browser bundle in `dist/`.

**Android, iOS and any other language:** the API is plain HTTP and JSON, so any HTTP client works.
- **Auth:** `POST /signup`, `/signin`, `/google`, `/phone/send`, `/phone/verify`, `/anonymous`, `/verify-email/send`, `/verify-email/confirm`, `/password-reset/request`, `/password-reset/confirm`, `/password/change`, `/refresh`, `/signout`, and `GET`/`PATCH`/`DELETE /me`. Send `Authorization: Bearer <access>` on other calls.
- **Database:** `POST /doc/*`, `PUT`, `PATCH`, `GET` and `DELETE /doc/*` (supports nested subcollections), `POST /batch`, `POST /query`, `POST /count`, and `POST /watch` (server-sent events).
- **Functions:** `POST /call/:name` with the body `{"data": ...}`.
- **Storage:** `PUT`/`POST /object/*`, `GET /object/*` (supports `Range`), `GET /meta/*`, `DELETE /object/*`, `GET /list`, and `PUT /rules`.

## Deploy as a cloud

One domain in front keeps everything on the same origin. CORS is also open on every service, so it works without the proxy too.

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'CADDY_EOF'
api.yourcloud.com {
  handle_path /authentication/* { reverse_proxy 127.0.0.1:4001 }
  handle_path /database/* { reverse_proxy 127.0.0.1:4002 { flush_interval -1 } }
  handle_path /functions/* { reverse_proxy 127.0.0.1:4003 }
  handle_path /storage/* { reverse_proxy 127.0.0.1:4004 }
}
CADDY_EOF
sudo systemctl reload caddy
```

Keep the services running with systemd:

```bash
sudo cp ~/.bun/bin/bun /usr/local/bin/bun
sudo useradd -r -d /opt/nikolinus nikolinus
sudo cp -r ../nikolinus /opt/ && sudo chown -R nikolinus /opt/nikolinus
sudo tee /etc/systemd/system/nikolinus@.service >/dev/null <<'SYSTEMD_EOF'
[Unit]
After=network.target postgresql.service

[Service]
User=nikolinus
WorkingDirectory=/opt/nikolinus/%i
ExecStart=/usr/local/bin/bun src/server.ts
Restart=always

[Install]
WantedBy=multi-user.target
SYSTEMD_EOF
sudo systemctl enable --now nikolinus@authentication nikolinus@database nikolinus@functions nikolinus@storage
```

## Before real customers

- **Multi-tenant:** the only tenant setting is `DATABASE_URL`, so run one stack per customer with its own Postgres database, `JWT_SECRET` and ports.
- **Brute force:** add rate limiting on `/signin`, `/signup`, `/phone/send`, and `/password-reset/request` at the proxy.
- **Webhooks & OAuth:** configure `GOOGLE_CLIENT_ID`, `SMS_WEBHOOK_URL`, and `EMAIL_WEBHOOK_URL` in `authentication/.env` to enable Google Sign-In audience checks, SMS OTP, and email delivery.
- **Realtime:** `LISTEN/NOTIFY` needs a direct Postgres connection, so a PgBouncer in front must use session mode.
