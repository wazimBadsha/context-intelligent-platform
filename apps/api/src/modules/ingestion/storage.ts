import {
  CreateBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client
} from "@aws-sdk/client-s3";

export interface RawUploadStorage {
  archive(key: string, body: Buffer, contentType: string, tenantId: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export class LocalS3CompatibleStorage implements RawUploadStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private bucketReady = false;

  constructor(options: { endpoint?: string; region?: string; bucket?: string } = {}) {
    this.bucket = options.bucket ?? process.env.S3_BUCKET ?? "context-intelligence-raw";
    this.client = new S3Client({
      endpoint: options.endpoint ?? process.env.S3_ENDPOINT ?? "http://localhost:4566",
      region: options.region ?? process.env.AWS_REGION ?? "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "test",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "test"
      }
    });
  }

  private async ensureBucket(): Promise<void> {
    if (this.bucketReady) return;
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch {
        // A concurrent creator may have created the bucket; verify before propagating.
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      }
    }
    this.bucketReady = true;
  }

  async archive(key: string, body: Buffer, contentType: string, tenantId: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      Metadata: { "tenant-id": tenantId }
    }));
  }

  async exists(key: string): Promise<boolean> {
    await this.ensureBucket();
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.client.destroy();
  }
}
