# 管理画面のコンテナー画像。ビルドの起点は admin-console フォルダ（aws/deploy-console.sh が CodeBuild で作る）
FROM public.ecr.aws/docker/library/python:3.12-slim

# AWS CLI v2（S3 の条件付き書き込み --if-match が使える版）と PyYAML
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl unzip ca-certificates \
 && curl -fsSL -o /tmp/awscliv2.zip "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" \
 && unzip -q /tmp/awscliv2.zip -d /tmp \
 && /tmp/aws/install \
 && rm -rf /tmp/aws /tmp/awscliv2.zip \
 && apt-get purge -y curl unzip && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir "PyYAML==6.0.2" \
 && useradd --system --uid 10001 --no-create-home --home-dir /tmp console

WORKDIR /app
COPY console.py ./
COPY static ./static

# root 以外で動かす。書き込むのは /tmp だけ（タスク定義でルートを読み取り専用にする）
USER 10001
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp AWS_PAGER=""
EXPOSE 18765
CMD ["python3", "console.py"]
