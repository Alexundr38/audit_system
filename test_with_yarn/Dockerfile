FROM node:20-alpine AS build
WORKDIR /app

# Установим yarn в alpine
RUN apk add --no-cache yarn

# 1. Копируем манифесты И папку с пакетом СРАЗУ
COPY package.json yarn.lock ./
COPY packages ./packages
COPY audit-config.json ./

# 2. Устанавливаем ВСЕ зависимости (теперь yarn найдет .tgz файл)
RUN yarn install --frozen-lockfile

# 3. Копируем исходники и конфиг
COPY tsconfig.json ./
COPY src ./src
COPY db ./db

# 4. Собираем проект
RUN yarn build

# === Production образ ===
FROM node:20-alpine
WORKDIR /app

RUN apk add --no-cache yarn

ENV NODE_ENV=production

# 1. Копируем манифесты и пакет
COPY package.json yarn.lock ./
COPY packages ./packages
COPY audit-config.json ./

# 2. Устанавливаем только production-зависимости
RUN yarn install --frozen-lockfile --production

# 3. Копируем собранный код из build-слоя
COPY --from=build /app/dist ./dist

# 4. Копируем db папку (нужна для audit-config.json)
COPY --from=build /app/db ./db

CMD ["node", "dist/index.js"]