import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { APP_CONFIG, AppConfig } from '../../config/config';

/** Identity extracted from a verified token, before it is matched to an ERP user. */
export interface VerifiedIdentity {
  /** Entra object id, or the ERP user id for dev tokens. */
  subject: string;
  email?: string;
  name?: string;
  source: 'entra' | 'dev';
}

const DEV_ISSUER = 'shashat-erp-dev';
const DEV_AUDIENCE = 'shashat-erp';

/**
 * Production: the web app signs users in with Microsoft Entra ID (Microsoft
 * 365) through MSAL and sends the access token issued for the ERP API. We
 * verify its signature against Entra's published keys, plus issuer and
 * audience. MFA is enforced by Conditional Access in Entra.
 *
 * Development and tests: tokens signed with DEV_AUTH_SECRET.
 */
@Injectable()
export class TokenVerifier {
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>;
  private readonly devKey?: Uint8Array;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    if (config.AUTH_MODE === 'entra') {
      this.jwks = createRemoteJWKSet(
        new URL(`https://login.microsoftonline.com/${config.ENTRA_TENANT_ID}/discovery/v2.0/keys`),
      );
    } else {
      this.devKey = new TextEncoder().encode(config.DEV_AUTH_SECRET);
    }
  }

  async verify(token: string): Promise<VerifiedIdentity> {
    try {
      return this.config.AUTH_MODE === 'entra'
        ? await this.verifyEntra(token)
        : await this.verifyDev(token);
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Invalid or expired token');
    }
  }

  private async verifyEntra(token: string): Promise<VerifiedIdentity> {
    const { payload } = await jwtVerify(token, this.jwks!, {
      issuer: `https://login.microsoftonline.com/${this.config.ENTRA_TENANT_ID}/v2.0`,
      audience: this.config.ENTRA_API_AUDIENCE,
    });
    const claims = payload as JWTPayload & {
      oid?: string;
      tid?: string;
      preferred_username?: string;
      upn?: string;
      email?: string;
      name?: string;
      amr?: string[];
    };
    if (!claims.oid || claims.tid !== this.config.ENTRA_TENANT_ID) {
      throw new UnauthorizedException('Token is not from the SHASHAT tenant');
    }
    if (this.config.AUTH_REQUIRE_MFA && !claims.amr?.includes('mfa')) {
      throw new UnauthorizedException('Multi-factor authentication is required');
    }
    return {
      subject: claims.oid,
      email: claims.preferred_username ?? claims.upn ?? claims.email,
      name: claims.name,
      source: 'entra',
    };
  }

  private async verifyDev(token: string): Promise<VerifiedIdentity> {
    const { payload } = await jwtVerify(token, this.devKey!, {
      issuer: DEV_ISSUER,
      audience: DEV_AUDIENCE,
    });
    if (!payload.sub) throw new UnauthorizedException('Invalid token');
    return { subject: payload.sub, source: 'dev' };
  }

  /** Development only: issue a token for an ERP user id. */
  async issueDevToken(userId: string, ttl = '8h'): Promise<string> {
    if (this.config.AUTH_MODE !== 'dev') throw new Error('Dev tokens are disabled');
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(DEV_ISSUER)
      .setAudience(DEV_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(ttl)
      .sign(this.devKey!);
  }
}
