/**
 * In-memory stand-in for the S3 client: answers the commands that the batch and
 * snapshot stores send. Several services can share one bucket.
 */

import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { CoordinatorService } from '../src/service/coordinator-service.js';

type BucketCommand = GetObjectCommand | ListObjectsV2Command | PutObjectCommand;

export class FakeBucket {
  readonly objects = new Map<string, Buffer>();
  /** Keys per page of a listing. S3 returns at most 1000. */
  pageSize = 1000;
  /** Decides which requests fail. */
  refuses: (command: BucketCommand) => boolean = () => false;

  /** Point a service's S3 client, which both of its S3 stores share, at this bucket. */
  attach(service: CoordinatorService): void {
    const client = service['s3BatchStore']!['client'];
    client.send = ((command: BucketCommand) => this.answer(command)) as unknown as S3Client['send'];
  }

  keys(part: string): string[] {
    return [...this.objects.keys()].filter(key => key.includes(part)).sort();
  }

  private async answer(command: BucketCommand): Promise<object> {
    if (this.refuses(command)) throw new Error('storage cannot be reached');

    if (command instanceof PutObjectCommand) {
      this.objects.set(command.input.Key!, Buffer.from(command.input.Body as string | Buffer));
      return {};
    }
    if (command instanceof GetObjectCommand) {
      const body = this.objects.get(command.input.Key!)!;
      return { Body: { transformToString: async () => body.toString(), transformToByteArray: async () => body } };
    }
    const { Prefix = '', StartAfter = '', ContinuationToken = StartAfter } = command.input;
    const found = this.keys(Prefix).filter(key => key.startsWith(Prefix) && key > ContinuationToken);
    const page = found.slice(0, this.pageSize);
    return {
      Contents: page.map(Key => ({ Key })),
      KeyCount: page.length,
      NextContinuationToken: found.length > page.length ? page[page.length - 1] : undefined,
    };
  }
}
