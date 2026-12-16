FROM node:24-alpine AS editor-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY public ./public
RUN ./node_modules/.bin/esbuild public/app.js --bundle --minify --format=esm --outfile=/out/app.js

FROM nginxinc/nginx-unprivileged:stable-alpine
ENV WORKSPACE_API_UPSTREAM=server:3000 NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 NGINX_ENVSUBST_FILTER=^(WORKSPACE_API_UPSTREAM|NGINX_LOCAL_RESOLVERS)$
COPY default.conf /etc/nginx/templates/default.conf.template
COPY public /usr/share/nginx/html
COPY --from=editor-build /out/app.js /usr/share/nginx/html/app.js
STOPSIGNAL SIGQUIT
